import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildApprovalPromptView,
  normalizeApprovalDecision,
  type ApprovalDecision,
  type ApprovalOperationType,
  type ApprovalPromptInput,
  type ApprovalPromptView,
} from "../core/approval-explanation.js";
import {
  DEFAULT_RESOLVED_LOCALE,
  translate,
  type ResolvedLocale,
} from "../core/i18n.js";

export type { ApprovalDecision, ApprovalOperationType } from "../core/approval-explanation.js";

export interface ApprovalPromptRequest extends ApprovalPromptInput {
  operationType: ApprovalOperationType;
  title: string;
  actionLabel: string;
  targetPath: string;
  detail: string;
  diffPreview?: string;
  commandPreview?: string;
  argsPreview?: string;
}

/** Payload sent over IPC to the pre-warmed approval window. */
export interface ApprovalUiPayload extends ApprovalPromptRequest {
  requestId: string;
  timeoutSeconds: number;
  allowForever: boolean;
  allowWrite30m: boolean;
}

export interface ApprovalPrompter {
  ask(request: ApprovalPromptRequest): Promise<ApprovalDecision>;
  /**
   * 对串行弹窗实现（桌面浮窗、无头降级弹窗），把「二次检查授权 → 仍需确认时弹窗 → 签发授权」
   * 放入同一串行队列，避免并发请求在前一个请求刚签发限时/会话/长期授权后重复弹窗。
   * 回调收到的 `askImmediate` 直接展示弹窗，不再二次排队。
   */
  runSerialized?<T>(
    task: (askImmediate: (request: ApprovalPromptRequest) => Promise<ApprovalDecision>) => Promise<T>
  ): Promise<T>;
}

function defaultDialogScriptPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..", "..", "scripts", "approval-dialog.ps1");
}

/** Plain-text rendering of the shared prompt view for the WinForms fallback dialog. */
export function buildFallbackPromptText(
  request: ApprovalPromptRequest,
  view: ApprovalPromptView,
  locale: ResolvedLocale = DEFAULT_RESOLVED_LOCALE
): string {
  const validityLabel = translate(locale, "approval.fallback.validityLabel");
  const labelSuffix = translate(locale, "approval.fallback.labelSuffix");
  const optionLines = view.options
    .map(
      (option, index) =>
        `${index + 1}. ${option.label}${labelSuffix}${option.impact}\n   ${validityLabel}${labelSuffix}${option.validity}`
    )
    .join("\n");
  return [
    `${translate(locale, "approval.fallback.originLabel")}${labelSuffix}${view.originText}${
      view.pairingTag ? translate(locale, "approval.fallback.pairingSuffix", { tag: view.pairingTag }) : ""
    }`,
    `${translate(locale, "approval.fallback.targetScopeLabel")}${labelSuffix}${view.targetScopeText}`,
    `${translate(locale, "approval.fallback.reasonLabel")}${labelSuffix}${view.reasonText}`,
    request.detail,
    request.commandPreview
      ? `${translate(locale, "approval.fallback.commandLabel")}${labelSuffix}${request.commandPreview}`
      : "",
    request.argsPreview
      ? `${translate(locale, "approval.fallback.argsPreviewLabel")}${labelSuffix}${request.argsPreview}`
      : "",
    request.diffPreview
      ? `${translate(locale, "approval.fallback.diffPreviewLabel")}${labelSuffix}\n${request.diffPreview.slice(0, 4000)}`
      : "",
    `${translate(locale, "approval.fallback.optionsHeader")}\n${optionLines}`,
    view.countdownText,
    view.channelNote,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * Fallback WinForms TopMost dialog prompter used only in headless CLI mode.
 * Electron Desktop Hub replaces this with a pre-warmed frameless BrowserWindow.
 */
export class WindowsPopupPrompter implements ApprovalPrompter {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly scriptPath: string;
  private readonly getLocale: () => ResolvedLocale;

  constructor(scriptPath = defaultDialogScriptPath(), getLocale: () => ResolvedLocale = () => DEFAULT_RESOLVED_LOCALE) {
    this.scriptPath = scriptPath;
    this.getLocale = getLocale;
  }

  ask(request: ApprovalPromptRequest): Promise<ApprovalDecision> {
    return this.runSerialized((askImmediate) => askImmediate(request));
  }

  runSerialized<T>(
    task: (askImmediate: (request: ApprovalPromptRequest) => Promise<ApprovalDecision>) => Promise<T>
  ): Promise<T> {
    const next = this.queue.then(() => task((request) => this.askNow(request)));
    this.queue = next.catch(() => undefined);
    return next;
  }

  private askNow(request: ApprovalPromptRequest): Promise<ApprovalDecision> {
    if (process.platform !== "win32") {
      // WinForms fallback only runs on Windows; report unavailable rather than user refusal.
      return Promise.resolve("prompt_error");
    }

    const locale = this.getLocale();
    const view = buildApprovalPromptView(request, locale);
    const payloadJson = JSON.stringify({
      title: request.title,
      actionLabel: request.actionLabel,
      targetPath: request.targetPath,
      detail: buildFallbackPromptText(request, view, locale),
      timeoutSeconds: view.timeoutSeconds,
      // Localized shell strings for the script; the script keeps its zh-CN defaults when absent.
      windowTitleFallback: translate(locale, "approval.fallback.windowTitle"),
      denyButtonFallback: translate(locale, "approval.opt.deny.label"),
      countdownFormat: translate(locale, "approval.countdown.label", {
        remaining: "{remaining}",
        limit: "{limit}",
      }),
      buttons: view.options.map((option) => ({
        id: option.id,
        label: option.label,
        tone: option.tone,
      })),
    });
    const b64 = Buffer.from(payloadJson, "utf8").toString("base64");

    return new Promise((resolve) => {
      let settled = false;
      const finish = (decision: ApprovalDecision) => {
        if (settled) return;
        settled = true;
        resolve(decision);
      };

      const child = spawn(
        "powershell.exe",
        ["-NoProfile", "-STA", "-NonInteractive", "-File", this.scriptPath],
        {
          env: {
            ...process.env,
            GEMINI_MCP_PROMPT_B64: b64,
          },
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        }
      );

      let stdout = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
      });

      // 兜底余量收紧到 3 秒：Gemini Web 客户端约 20 秒 deadline，
      // 超时拒绝响应必须在 deadline 之前送回，而不是之后再关闭进程。
      const hardTimeoutMs = (view.timeoutSeconds + 3) * 1000;
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // Ignore kill failures on already-exited processes.
        }
        finish("timeout");
      }, hardTimeoutMs);

      child.once("error", () => {
        clearTimeout(timer);
        // Launch failure is not a user choice.
        finish("prompt_error");
      });

      child.once("exit", () => {
        clearTimeout(timer);
        const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
        const lastLine = lines[lines.length - 1] ?? "";
        try {
          const parsed = JSON.parse(lastLine) as { decision?: unknown };
          if (parsed.decision === undefined) {
            finish("prompt_error");
            return;
          }
          finish(normalizeApprovalDecision(parsed.decision, request.operationType, request));
        } catch {
          // Script crashed or produced non-JSON output: no valid user decision was observed.
          finish("prompt_error");
        }
      });
    });
  }
}
