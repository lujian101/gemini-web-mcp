/**
 * 桌面权限弹窗多场景演练预览的纯数据构造模块。
 * 不依赖 Node 或 Electron API，供主进程 IPC、审批浮窗内场景切换、主界面预览卡片与单测共用。
 * 所有构造结果均标记 `isTestPreview: true`，只用于无副作用界面熟悉，不读取磁盘也不签发任何授权。
 */

import type { ApprovalPromptRequest } from "../approval/popup.js";
import {
  resolveWriteGrantMinutes,
  type ApprovalOperationType,
} from "./approval-explanation.js";
import {
  DEFAULT_RESOLVED_LOCALE,
  translate,
  type ResolvedLocale,
} from "./i18n.js";

export const APPROVAL_PREVIEW_SCENARIOS: readonly ApprovalOperationType[] = [
  "read",
  "write",
  "command",
  "mcp_bridge",
];

export interface ApprovalPreviewOptions {
  locale?: ResolvedLocale;
  timeoutSeconds?: number;
  writeGrantMinutes?: number;
  sampleRootPath?: string;
}

const DEFAULT_SAMPLE_ROOT = "C:\\Projects\\example-workspace";

const SAMPLE_WRITE_DIFF = [
  "@@ -12,4 +12,5 @@",
  " export const DEFAULT_CONFIG = {",
  "-  approvalTimeoutSeconds: 15,",
  "+  approvalTimeoutSeconds: 18,",
  "+  previewModeNoTimeout: true,",
  " };",
].join("\n");

const SAMPLE_BRIDGE_ARGS = JSON.stringify(
  {
    owner: "example-org",
    repo: "demo-app",
    title: "Add approval popup preview walkthrough",
  },
  null,
  2
);

export function normalizeApprovalPreviewScenario(raw: unknown): ApprovalOperationType {
  if (raw === "read" || raw === "write" || raw === "command" || raw === "mcp_bridge") {
    return raw;
  }
  return "read";
}

function joinSamplePath(root: string, ...segments: string[]): string {
  const sep = root.includes("\\") ? "\\" : "/";
  const trimmed = root.replace(/[\\/]+$/, "");
  return [trimmed, ...segments].join(sep);
}

/**
 * 构造指定审批环节的演练弹窗请求。
 * 保持与真实运行态一致的字段、按钮开关与预览区块，便于用户在不限时状态下提前熟悉所有环节。
 */
export function buildApprovalPreviewRequest(
  scenario: ApprovalOperationType,
  options: ApprovalPreviewOptions = {}
): ApprovalPromptRequest {
  const locale = options.locale ?? DEFAULT_RESOLVED_LOCALE;
  const timeoutSeconds =
    typeof options.timeoutSeconds === "number" && Number.isFinite(options.timeoutSeconds) && options.timeoutSeconds >= 1
      ? Math.round(options.timeoutSeconds)
      : 15;
  const writeGrantMinutes = resolveWriteGrantMinutes({ writeGrantMinutes: options.writeGrantMinutes });
  const sampleRoot =
    typeof options.sampleRootPath === "string" && options.sampleRootPath.trim()
      ? options.sampleRootPath.trim()
      : DEFAULT_SAMPLE_ROOT;
  const sampleProjectName = "example-workspace";
  const previewPairingTag = translate(locale, "approval.preview.pairingTag");

  switch (scenario) {
    case "write": {
      const parentDir = joinSamplePath(sampleRoot, "src");
      const targetFile = joinSamplePath(parentDir, "config.ts");
      return {
        operationType: "write",
        title: translate(locale, "approval.preview.write.title"),
        actionLabel: translate(locale, "approval.preview.write.actionLabel"),
        targetPath: targetFile,
        detail: translate(locale, "approval.preview.write.detail"),
        projectName: sampleProjectName,
        diffPreview: SAMPLE_WRITE_DIFF,
        timeoutSeconds,
        allowForever: false,
        allowWrite30m: true,
        toolName: "edit_file",
        writeGrantMinutes,
        grantRootPath: sampleRoot,
        parentDir,
        writeAnchorKind: "project",
        targetScope: translate(locale, "approval.preview.write.targetScope", {
          name: sampleProjectName,
          root: sampleRoot,
        }),
        askReason: translate(locale, "approval.preview.write.askReason", {
          name: sampleProjectName,
          parent: parentDir,
        }),
        pairingTag: previewPairingTag,
        isTestPreview: true,
      };
    }

    case "command":
      return {
        operationType: "command",
        title: translate(locale, "approval.preview.command.title"),
        actionLabel: translate(locale, "approval.preview.command.actionLabel"),
        targetPath: sampleRoot,
        detail: translate(locale, "approval.preview.command.detail"),
        projectName: sampleProjectName,
        commandPreview: "pnpm test -- --run",
        timeoutSeconds,
        allowForever: false,
        allowWrite30m: false,
        toolName: "run_command",
        targetScope: translate(locale, "approval.preview.command.targetScope", {
          cwd: sampleRoot,
          name: sampleProjectName,
        }),
        askReason: translate(locale, "approval.preview.command.askReason", {
          name: sampleProjectName,
        }),
        pairingTag: previewPairingTag,
        isTestPreview: true,
      };

    case "mcp_bridge": {
      const target = "github > create_issue";
      return {
        operationType: "mcp_bridge",
        title: translate(locale, "approval.preview.bridge.title"),
        actionLabel: translate(locale, "approval.preview.bridge.actionLabel", {
          tool: "mcp__github__create_issue",
        }),
        targetPath: target,
        detail: translate(locale, "approval.preview.bridge.detail"),
        argsPreview: SAMPLE_BRIDGE_ARGS,
        timeoutSeconds,
        allowForever: false,
        allowWrite30m: false,
        toolName: "mcp__github__create_issue",
        originDetail: translate(locale, "approval.preview.bridge.originDetail"),
        targetScope: translate(locale, "approval.preview.bridge.targetScope", { target }),
        askReason: translate(locale, "approval.preview.bridge.askReason"),
        pairingTag: previewPairingTag,
        isTestPreview: true,
      };
    }

    case "read":
    default:
      return {
        operationType: "read",
        title: translate(locale, "approval.preview.read.title"),
        actionLabel: translate(locale, "approval.preview.read.actionLabel"),
        targetPath: sampleRoot,
        detail: translate(locale, "approval.preview.read.detail"),
        projectName: sampleProjectName,
        timeoutSeconds,
        allowForever: true,
        allowWrite30m: false,
        toolName: "read_file",
        grantRootPath: sampleRoot,
        grantAnchorKind: "project",
        targetScope: translate(locale, "approval.preview.read.targetScope", {
          name: sampleProjectName,
          path: sampleRoot,
        }),
        askReason: translate(locale, "approval.preview.read.askReason", {
          name: sampleProjectName,
        }),
        pairingTag: previewPairingTag,
        isTestPreview: true,
      };
  }
}
