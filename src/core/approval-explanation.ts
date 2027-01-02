/**
 * 审批浮窗、无头降级弹窗与活动详情「判定说明」共用的选项集合、决定归一化、说明文案与快照模块。
 * 有意把「本次提供哪些选项、能否放行、选项文字与影响/有效期说明」放在同一纯模块：浮窗展示什么，
 * 记录就快照什么、回查就回查什么，避免界面文案与实际放行策略各自漂移。
 * 不依赖 Node 或 Electron API，主进程、渲染进程与测试均可引用；本模块只做纯数据计算，不读写授权或磁盘状态。
 * 所有说明文案支持传入目标语言（`ResolvedLocale`），缺省回退默认语言以兼容既有调用方；
 * 选项集合与决定归一化保持语言无关，判定语义不随语言变化。
 */

import { DEFAULT_RESOLVED_LOCALE, translate, type ResolvedLocale, type TranslationKey } from "./i18n.js";

export type ApprovalOperationType =
  | "read"
  | "write"
  | "command"
  | "mcp_bridge"
  | "desktop_control"
  | "desktop_observe";

export type ApprovalOptionId =
  | "allow_once"
  | "allow_session"
  | "allow_forever"
  | "allow_write_30m"
  | "allow_desktop_control_timed"
  | "allow_desktop_observe_session"
  | "deny";

/**
 * 审批决定结果包含浮窗可点击选项；`timeout` 为倒计时/兜底超时；
 * `prompt_error` 表示弹窗进程异常、无有效返回或交回了本次未提供的选项（非人工主动拒绝）。
 */
export type ApprovalDecision = ApprovalOptionId | "timeout" | "prompt_error";

export interface ApprovalOptionFlags {
  allowForever?: boolean;
  allowWrite30m?: boolean;
}

/** 三种确认渠道的分条说明（本机浮窗、本地配对页、Gemini 网页提示）。 */
export function approvalChannelPoints(
  locale: ResolvedLocale = DEFAULT_RESOLVED_LOCALE
): Array<{ label: string; text: string }> {
  return [
    {
      label: translate(locale, "approval.channel.local.label"),
      text: translate(locale, "approval.channel.local.text"),
    },
    {
      label: translate(locale, "approval.channel.pairing.label"),
      text: translate(locale, "approval.channel.pairing.text"),
    },
    {
      label: translate(locale, "approval.channel.web.label"),
      text: translate(locale, "approval.channel.web.text"),
    },
  ];
}

/**
 * 三种容易混淆的交互渠道说明：本机审批浮窗、浏览器内本地配对页、Gemini 网页确认提示。
 * 降级弹窗与活动详情回查共用这段文字（浮窗分条展示同一来源的分条说明）。
 */
export function approvalChannelNote(locale: ResolvedLocale = DEFAULT_RESOLVED_LOCALE): string {
  const [first, second, third] = approvalChannelPoints(locale);
  return translate(locale, "approval.channelNote", {
    label1: first.label,
    text1: first.text,
    label2: second.label,
    text2: second.text,
    label3: third.label,
    text3: third.text,
  });
}

/** 中文（缺省语言）渠道说明常量：兼容既有调用方，新界面请改用 `approvalChannelPoints/Note(locale)`。 */
export const APPROVAL_CHANNEL_POINTS: Array<{ label: string; text: string }> =
  approvalChannelPoints(DEFAULT_RESOLVED_LOCALE);
export const APPROVAL_CHANNEL_NOTE = approvalChannelNote(DEFAULT_RESOLVED_LOCALE);

/** 构造审批说明所需的输入字段；`ApprovalPromptRequest` 在此基础上补充界面排版字段。 */
export interface ApprovalPromptInput {
  operationType: ApprovalOperationType;
  title: string;
  actionLabel: string;
  targetPath: string;
  detail: string;
  projectName?: string;
  timeoutSeconds?: number;
  allowForever?: boolean;
  allowWrite30m?: boolean;
  /** 发起调用的工具名（如 read_file、write_file、run_command、桥接工具方法名）。 */
  toolName?: string;
  /** 限时写入配置的分钟数；不传时按默认值 30 说明。 */
  writeGrantMinutes?: number;
  /** 临时桌面操控许可的分钟数。 */
  desktopControlGrantMinutes?: number;
  /** 若选择会话/长期/限时授权，授权实际锚定的目录根。 */
  grantRootPath?: string;
  /** 写入目标文件的父目录（用于提示限时写入范围是否大于当前父目录）。 */
  parentDir?: string;
  /** 写入锚定根对应的界面行类型：决定能否在界面对单行点「收回临时写入」。 */
  writeAnchorKind?: "project" | "directory" | "bare";
  /** 读取授权锚定对象：精确命中已登记项目根目录为 `project`，其余（普通目录或项目内子目录）为 `directory`。 */
  grantAnchorKind?: "project" | "directory";
  /** 目标与授权范围的一句话说明。 */
  targetScope?: string;
  /** 本次为什么弹窗（为什么既有策略与授权没有自动放行）。 */
  askReason?: string;
  /** 发起方的补充说明（如桥接服务与上游工具；不得包含配对标识或令牌）。 */
  originDetail?: string;
  /** 仅供浮窗界面现场区分不同配对的短标识；绝不写入活动记录快照。 */
  pairingTag?: string;
  /** 桌面「测试审批弹窗」的无副作用演练预览。 */
  isTestPreview?: boolean;
}

export interface ApprovalOptionView {
  id: ApprovalOptionId;
  label: string;
  /** 选择后会发生什么：覆盖什么、不覆盖什么、有没有附带副作用。 */
  impact: string;
  /** 授权本身的有效期与失效条件（与审批等待倒计时分开）。 */
  validity: string;
  tone: "neutral" | "primary" | "amber" | "danger";
}

export interface ApprovalPromptView {
  originText: string;
  /** 仅界面显示用；`snapshotFromPromptView` 不会把它写进活动记录。 */
  pairingTag?: string;
  targetScopeText: string;
  reasonText: string;
  timeoutSeconds: number;
  countdownText: string;
  channelNote: string;
  options: ApprovalOptionView[];
}

export interface ActivityPromptOptionSnapshot {
  id: ApprovalOptionId;
  label: string;
  impact: string;
  validity: string;
}

/**
 * 随活动记录持久化的浮窗快照（挂在 `decision.prompt` 下）。
 * 只保存浮窗当时展示且回查要用的文字与选项，不含配对标识或配对短标识；旧版本记录只有 `timeoutSeconds`。
 */
export interface ActivityPromptSnapshot {
  timeoutSeconds: number;
  origin?: string;
  reason?: string;
  targetScope?: string;
  options?: ActivityPromptOptionSnapshot[];
}

const DEFAULT_WRITE_GRANT_MINUTES = 30;

export function resolveDesktopControlGrantMinutes(input: { desktopControlGrantMinutes?: number }): number {
  const value = input.desktopControlGrantMinutes;
  return typeof value === "number" && Number.isFinite(value) && value >= 1 && value <= 30
    ? Math.round(value)
    : 10;
}

export function resolveWriteGrantMinutes(input: { writeGrantMinutes?: number }): number {
  const value = input.writeGrantMinutes;
  if (typeof value === "number" && Number.isFinite(value) && value >= 1) {
    return Math.round(value);
  }
  return DEFAULT_WRITE_GRANT_MINUTES;
}

/**
 * 每种操作实际支持的弹窗选项（含末尾的「拒绝」），顺序与浮窗展示顺序一致。
 * 一次性读取给会话与长期记住；写入给单次与限时写入；命令只给单次；桥接给单次与单工具会话放行。
 */
export function allowedApprovalOptions(
  operationType: ApprovalOperationType,
  flags: ApprovalOptionFlags = {}
): ApprovalOptionId[] {
  switch (operationType) {
    case "read":
      return flags.allowForever
        ? ["allow_once", "allow_forever", "allow_session", "deny"]
        : ["allow_once", "allow_session", "deny"];
    case "write":
      return flags.allowWrite30m
        ? ["allow_once", "allow_write_30m", "deny"]
        : ["allow_once", "deny"];
    case "command":
      return ["allow_once", "deny"];
    case "mcp_bridge":
      return ["allow_once", "allow_session", "deny"];
    case "desktop_control":
      return ["allow_once", "allow_desktop_control_timed", "deny"];
    case "desktop_observe":
      return ["allow_once", "allow_desktop_observe_session", "deny"];
    default:
      return ["deny"];
  }
}

/** 判断一个已归一化的决定对该操作类型是否真的代表放行。 */
export function isApprovalAllowedForOperation(
  decision: ApprovalDecision,
  operationType: ApprovalOperationType,
  flags: ApprovalOptionFlags = {}
): boolean {
  return (
    decision !== "timeout" &&
    decision !== "prompt_error" &&
    (allowedApprovalOptions(operationType, flags) as string[]).includes(decision) &&
    decision !== "deny"
  );
}

/**
 * 把任何来源（桌面 IPC、降级脚本、测试替身或外部 prompter）交回的决定收敛到明确结果：
 * 本次提供的合法选项、`deny`、`timeout`、`prompt_error` 原样保留；越权选项（例如命令收到
 * `allow_session`）或无法识别的输出一律归为 `prompt_error`，绝不伪装成用户主动点击「拒绝」。
 */
export function normalizeApprovalDecision(
  raw: unknown,
  operationType: ApprovalOperationType,
  flags: ApprovalOptionFlags = {}
): ApprovalDecision {
  if (raw === "timeout" || raw === "prompt_error") return raw;
  if (typeof raw === "string") {
    const allowed = allowedApprovalOptions(operationType, flags);
    if ((allowed as string[]).includes(raw)) return raw as ApprovalDecision;
  }
  return "prompt_error";
}

/** 各门禁统一的弹窗未放行说明（`deny`、`timeout`、`prompt_error` 三种拒绝原因分开表述）。 */
export function describePromptRefusalSummary(
  decision: ApprovalDecision,
  operationType: ApprovalOperationType,
  locale: ResolvedLocale = DEFAULT_RESOLVED_LOCALE
): string {
  if (decision === "timeout") {
    const timeoutKey: Record<ApprovalOperationType, TranslationKey> = {
      read: "approval.refusal.timeout.read",
      write: "approval.refusal.timeout.write",
      command: "approval.refusal.timeout.command",
      mcp_bridge: "approval.refusal.timeout.mcp_bridge",
      desktop_control: "approval.desktop.timeout",
      desktop_observe: "approval.desktop.timeout",
    };
    return translate(locale, timeoutKey[operationType]);
  }
  if (decision === "deny") {
    const denyKey: Record<ApprovalOperationType, TranslationKey> = {
      read: "approval.refusal.deny.read",
      write: "approval.refusal.deny.write",
      command: "approval.refusal.deny.command",
      mcp_bridge: "approval.refusal.deny.mcp_bridge",
      desktop_control: "approval.desktop.denied",
      desktop_observe: "approval.desktop.denied",
    };
    return translate(locale, denyKey[operationType]);
  }
  return translate(locale, "approval.refusal.promptError");
}

function defaultTargetScope(input: ApprovalPromptInput, locale: ResolvedLocale): string {
  switch (input.operationType) {
    case "desktop_control":
      return translate(locale, "approval.desktop.control.scope", { target: input.targetPath });
    case "desktop_observe":
      return translate(locale, "approval.desktop.observe.scope", { target: input.targetPath });
    case "command":
      return translate(locale, "approval.scope.command", { target: input.targetPath });
    case "mcp_bridge":
      return translate(locale, "approval.scope.bridge", { target: input.targetPath });
    case "write":
      return translate(locale, "approval.scope.write", { target: input.targetPath });
    case "read":
      return translate(locale, "approval.scope.read", { target: input.targetPath });
  }
}

function defaultAskReason(input: ApprovalPromptInput, locale: ResolvedLocale): string {
  switch (input.operationType) {
    case "desktop_control":
      return translate(locale, "approval.desktop.control.reason");
    case "desktop_observe":
      return translate(locale, "approval.desktop.observe.reason");
    case "read":
      return translate(locale, "approval.reason.read");
    case "write":
      return translate(locale, "approval.reason.write");
    case "command":
      return translate(locale, "approval.reason.command");
    case "mcp_bridge":
      return translate(locale, "approval.reason.bridge");
  }
}

function buildOriginText(input: ApprovalPromptInput, locale: ResolvedLocale): string {
  if (input.isTestPreview) {
    return translate(locale, "approval.origin.testPreview");
  }
  const parts = [translate(locale, "approval.origin.base")];
  if (input.toolName) parts.push(translate(locale, "approval.origin.tool", { tool: input.toolName }));
  if (input.projectName) {
    parts.push(translate(locale, "approval.origin.project", { project: input.projectName }));
  }
  if (input.originDetail) parts.push(input.originDetail);
  return parts.join(" · ");
}

function denyOption(operationType: ApprovalOperationType, locale: ResolvedLocale): ApprovalOptionView {
  const impactKey: Record<ApprovalOperationType, TranslationKey> = {
    read: "approval.opt.deny.impact.read",
    write: "approval.opt.deny.impact.write",
    command: "approval.opt.deny.impact.command",
    mcp_bridge: "approval.opt.deny.impact.bridge",
    desktop_control: "approval.desktop.denyImpact",
    desktop_observe: "approval.desktop.denyImpact",
  };
  return {
    id: "deny",
    label: translate(locale, "approval.opt.deny.label"),
    impact: translate(locale, impactKey[operationType]),
    validity: translate(locale, "approval.opt.deny.validity"),
    tone: "neutral",
  };
}

function timedWriteValidity(
  writeAnchorKind: ApprovalPromptInput["writeAnchorKind"],
  minutes: number,
  locale: ResolvedLocale
): string {
  const base = translate(locale, "approval.opt.write30m.validity.base", { minutes });
  const variantKey =
    writeAnchorKind === "project"
      ? "approval.opt.write30m.validity.project"
      : writeAnchorKind === "directory"
        ? "approval.opt.write30m.validity.directory"
        : "approval.opt.write30m.validity.bare";
  return base + translate(locale, variantKey);
}

function optionViewFor(
  id: ApprovalOptionId,
  input: ApprovalPromptInput,
  writeGrantMinutes: number,
  locale: ResolvedLocale
): ApprovalOptionView {
  const target = input.targetPath;
  const root = input.grantRootPath || input.targetPath;
  switch (id) {
    case "allow_once":
      if (input.operationType === "desktop_control" || input.operationType === "desktop_observe") {
        return {
          id,
          label: translate(locale, "approval.desktop.once.label"),
          impact: translate(locale, "approval.desktop.once.impact", { target }),
          validity: translate(locale, "approval.desktop.once.validity"),
          tone: "neutral",
        };
      }
      if (input.operationType === "read") {
        return {
          id,
          label: translate(locale, "approval.opt.once.read.label"),
          impact: translate(locale, "approval.opt.once.read.impact", { target }),
          validity: translate(locale, "approval.opt.once.read.validity"),
          tone: "neutral",
        };
      }
      if (input.operationType === "write") {
        return {
          id,
          label: translate(locale, "approval.opt.once.write.label"),
          impact: translate(locale, "approval.opt.once.write.impact", { target }),
          validity: translate(locale, "approval.opt.once.write.validity"),
          tone: "neutral",
        };
      }
      if (input.operationType === "command") {
        return {
          id,
          label: translate(locale, "approval.opt.once.command.label"),
          impact: translate(locale, "approval.opt.once.command.impact", { target }),
          validity: translate(locale, "approval.opt.once.command.validity"),
          tone: "danger",
        };
      }
      return {
        id,
        label: translate(locale, "approval.opt.once.bridge.label"),
        impact: translate(locale, "approval.opt.once.bridge.impact", { target }),
        validity: translate(locale, "approval.opt.once.bridge.validity"),
        tone: "neutral",
      };

    case "allow_session":
      if (input.operationType === "read") {
        if (input.grantAnchorKind === "project") {
          return {
            id,
            label: translate(locale, "approval.opt.session.read.project.label"),
            impact: translate(locale, "approval.opt.session.read.project.impact", {
              root,
              project: input.projectName ?? "",
            }),
            validity: translate(locale, "approval.opt.session.read.project.validity"),
            tone: "primary",
          };
        }
        return {
          id,
          label: translate(locale, "approval.opt.session.read.dir.label"),
          impact: translate(locale, "approval.opt.session.read.dir.impact", { root }),
          validity: translate(locale, "approval.opt.session.read.dir.validity"),
          tone: "primary",
        };
      }
      return {
        id,
        label: translate(locale, "approval.opt.session.bridge.label"),
        impact: translate(locale, "approval.opt.session.bridge.impact", { target }),
        validity: translate(locale, "approval.opt.session.bridge.validity"),
        tone: "primary",
      };

    case "allow_forever":
      if (input.grantAnchorKind === "project") {
        return {
          id,
          label: translate(locale, "approval.opt.forever.label"),
          impact: translate(locale, "approval.opt.forever.project.impact", {
            root,
            project: input.projectName ?? "",
          }),
          validity: translate(locale, "approval.opt.forever.project.validity"),
          tone: "neutral",
        };
      }
      return {
        id,
        label: translate(locale, "approval.opt.forever.label"),
        impact: translate(locale, "approval.opt.forever.dir.impact", { root }),
        validity: translate(locale, "approval.opt.forever.dir.validity"),
        tone: "neutral",
      };

    case "allow_write_30m": {
      const widened = root !== (input.parentDir ?? "");
      const scopeText = widened
        ? translate(locale, "approval.opt.write30m.scope.wide", {
            root,
            minutes: writeGrantMinutes,
            parent: input.parentDir ?? "",
          })
        : translate(locale, "approval.opt.write30m.scope.exact", {
            root,
            minutes: writeGrantMinutes,
          });
      return {
        id,
        label: translate(locale, "approval.opt.write30m.label", { minutes: writeGrantMinutes }),
        impact: translate(locale, "approval.opt.write30m.impact", { scope: scopeText }),
        validity: timedWriteValidity(
          input.writeAnchorKind ?? (input.projectName ? "project" : "bare"),
          writeGrantMinutes,
          locale
        ),
        tone: "amber",
      };
    }

    case "allow_desktop_control_timed": {
      const minutes = resolveDesktopControlGrantMinutes(input);
      return {
        id,
        label: translate(locale, "approval.desktop.control.label", { minutes }),
        impact: translate(locale, "approval.desktop.control.impact"),
        validity: translate(locale, "approval.desktop.control.validity", { minutes }),
        tone: "amber",
      };
    }
    case "allow_desktop_observe_session":
      return {
        id,
        label: translate(locale, "approval.desktop.observe.label"),
        impact: translate(locale, "approval.desktop.observe.impact"),
        validity: translate(locale, "approval.desktop.observe.validity"),
        tone: "primary",
      };
    case "deny":
      return denyOption(input.operationType, locale);
  }
}

/** 由审批请求构造浮窗展示视图；选项说明同时是活动记录快照的来源。缺省语言为中文，兼容既有调用方。 */
export function buildApprovalPromptView(
  input: ApprovalPromptInput,
  locale: ResolvedLocale = DEFAULT_RESOLVED_LOCALE
): ApprovalPromptView {
  const writeGrantMinutes = resolveWriteGrantMinutes(input);
  const timeoutSeconds = input.timeoutSeconds ?? 15;
  const options = allowedApprovalOptions(input.operationType, input).map((id) =>
    optionViewFor(id, input, writeGrantMinutes, locale)
  );
  return {
    originText: buildOriginText(input, locale),
    ...(input.pairingTag ? { pairingTag: input.pairingTag } : {}),
    targetScopeText: input.targetScope ?? defaultTargetScope(input, locale),
    reasonText: input.askReason ?? defaultAskReason(input, locale),
    timeoutSeconds,
    countdownText: translate(locale, "approval.countdown.note", { seconds: timeoutSeconds }),
    channelNote: approvalChannelNote(locale),
    options,
  };
}

/** 浮窗底部实时倒计时的统一文案（Electron 浮窗调用；脚本弹窗在初始化与每次 tick 复用同一模板格式）。 */
export function formatApprovalCountdownLabel(
  remainingSeconds: number,
  timeoutSeconds: number,
  locale: ResolvedLocale = DEFAULT_RESOLVED_LOCALE
): string {
  return translate(locale, "approval.countdown.label", {
    remaining: remainingSeconds,
    limit: timeoutSeconds,
  });
}

/** 从浮窗视图提取可持久化的快照：只保留回查消费的字段与当时选项全文，不写入配对短标识。 */
export function snapshotFromPromptView(view: ApprovalPromptView): ActivityPromptSnapshot {
  return {
    timeoutSeconds: view.timeoutSeconds,
    origin: view.originText,
    reason: view.reasonText,
    targetScope: view.targetScopeText,
    options: view.options.map(({ id, label, impact, validity }) => ({
      id,
      label,
      impact,
      validity,
    })),
  };
}
