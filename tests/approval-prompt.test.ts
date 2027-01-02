import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach } from "vitest";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
import {
  allowedApprovalOptions,
  approvalChannelNote,
  approvalChannelPoints,
  buildApprovalPromptView,
  formatApprovalCountdownLabel,
  isApprovalAllowedForOperation,
  normalizeApprovalDecision,
  snapshotFromPromptView,
  APPROVAL_CHANNEL_NOTE,
  APPROVAL_CHANNEL_POINTS,
} from "../src/core/approval-explanation.js";
import { buildFallbackPromptText, type ApprovalPromptRequest } from "../src/approval/popup.js";
import {
  APPROVAL_PREVIEW_SCENARIOS,
  buildApprovalPreviewRequest,
  normalizeApprovalPreviewScenario,
} from "../src/core/approval-preview.js";

function readRequest(overrides: Partial<ApprovalPromptRequest> = {}): ApprovalPromptRequest {
  return {
    operationType: "read",
    title: "Gemini Web MCP 读取授权",
    actionLabel: "Gemini Web 请求读取目录（read_file）",
    targetPath: "D:\\work\\demo",
    detail: "读取文件",
    timeoutSeconds: 15,
    allowForever: true,
    allowWrite30m: false,
    ...overrides,
  };
}

function optionById(view: ReturnType<typeof buildApprovalPromptView>, id: string) {
  const found = view.options.find((option) => option.id === id);
  expect(found, `浮窗应提供选项 ${id}`).toBeDefined();
  return found!;
}

describe("审批浮窗与活动记录共用的选项与说明规则", () => {
  it("桌面操控与观察只接受各自的专用审批选项", () => {
    const flags = { allowForever: true, allowWrite30m: true };
    for (const [operation, scopedDecision, otherDecision] of [
      ["desktop_control", "allow_desktop_control_timed", "allow_desktop_observe_session"],
      ["desktop_observe", "allow_desktop_observe_session", "allow_desktop_control_timed"],
    ] as const) {
      expect(allowedApprovalOptions(operation, flags)).toEqual(["allow_once", scopedDecision, "deny"]);
      expect(isApprovalAllowedForOperation(scopedDecision, operation, flags)).toBe(true);
      for (const denied of [otherDecision, "allow_session", "allow_forever", "allow_write_30m"]) {
        expect(normalizeApprovalDecision(denied, operation, flags)).toBe("prompt_error");
      }
      expect(normalizeApprovalDecision(scopedDecision, "mcp_bridge", flags)).toBe("prompt_error");
    }
  });

  it.each([
    ["zh-CN", "临时允许操控（12 分钟）", "当前配对", "12 分钟", "允许本次会话观察", "断开"],
    ["en-US", "Temporarily allow control (12 min)", "current pairing", "12 minutes", "Allow observation for this session", "disconnects"],
  ] as const)("用 %s 说明桌面许可的范围和有效期", (locale, controlLabel, scope, duration, observeLabel, sessionEnd) => {
    const control = buildApprovalPromptView(
      { ...readRequest({ operationType: "desktop_control" }), desktopControlGrantMinutes: 12 },
      locale
    );
    const timed = optionById(control, "allow_desktop_control_timed");
    expect(timed.label).toBe(controlLabel);
    expect(timed.impact).toContain(scope);
    expect(timed.validity).toContain(duration);

    const observe = buildApprovalPromptView(readRequest({ operationType: "desktop_observe" }), locale);
    const session = optionById(observe, "allow_desktop_observe_session");
    expect(session.label).toBe(observeLabel);
    expect(session.impact).toContain(scope);
    expect(session.validity).toContain(sessionEnd);
  });

  it("选项集合按操作类型收敛，与实际策略一致", () => {
    expect(allowedApprovalOptions("read", { allowForever: true })).toEqual([
      "allow_once",
      "allow_forever",
      "allow_session",
      "deny",
    ]);
    expect(allowedApprovalOptions("read", { allowForever: false })).toEqual([
      "allow_once",
      "allow_session",
      "deny",
    ]);
    expect(allowedApprovalOptions("write", { allowWrite30m: true })).toEqual([
      "allow_once",
      "allow_write_30m",
      "deny",
    ]);
    expect(allowedApprovalOptions("write", { allowWrite30m: false })).toEqual([
      "allow_once",
      "deny",
    ]);
    expect(allowedApprovalOptions("command", {})).toEqual(["allow_once", "deny"]);
    expect(allowedApprovalOptions("mcp_bridge", {})).toEqual([
      "allow_once",
      "allow_session",
      "deny",
    ]);
  });

  it("一次性读取：项目根与普通目录/子目录的影响和有效期分开说明", () => {
    const projectRoot = buildApprovalPromptView(
      readRequest({
        toolName: "read_file",
        projectName: "demo",
        grantAnchorKind: "project",
        grantRootPath: "D:\\work\\demo",
        targetScope: "已登记项目「demo」的根目录",
        askReason: "项目「demo」的读取策略为「每次询问」，当前配对会话尚未获准读取",
      })
    );
    expect(projectRoot.options.map((option) => option.id)).toEqual([
      "allow_once",
      "allow_forever",
      "allow_session",
      "deny",
    ]);
    const once = optionById(projectRoot, "allow_once");
    expect(once.label).toBe("仅本次允许");
    expect(once.impact + once.validity).toContain("仅本次");
    expect(once.validity).toContain("不留存");

    const session = optionById(projectRoot, "allow_session");
    expect(session.impact).toContain("D:\\work\\demo");
    expect(session.impact).toContain("当前配对");
    expect(session.impact).toContain("读取策略");
    expect(session.validity).toContain("服务重启");

    const forever = optionById(projectRoot, "allow_forever");
    expect(forever.impact).toContain("自动允许");
    expect(forever.validity).toContain("所有已配对连接");
    expect(forever.validity).toContain("项目");

    const subDir = buildApprovalPromptView(
      readRequest({
        targetPath: "D:\\work\\demo\\src",
        projectName: "demo",
        grantAnchorKind: "directory",
        grantRootPath: "D:\\work\\demo\\src",
      })
    );
    const subForever = optionById(subDir, "allow_forever");
    expect(subForever.impact).toContain("D:\\work\\demo\\src");
    expect(subForever.impact).not.toContain("切换为「自动允许」");
    expect(subForever.impact + subForever.validity).toContain("安全与权限");
    const subSession = optionById(subDir, "allow_session");
    expect(subSession.impact).toContain("D:\\work\\demo\\src");
    expect(subSession.impact).toContain("当前配对");
  });

  it("限时写入：按配置分钟数与实际锚定目录说明，写明写入成功才签发且不附带读取和命令许可", () => {
    const view = buildApprovalPromptView({
      operationType: "write",
      title: "Gemini Web MCP 写入确认",
      actionLabel: "Gemini Web 请求修改文件",
      targetPath: "D:\\work\\demo\\src\\deep\\a.ts",
      parentDir: "D:\\work\\demo\\src\\deep",
      grantRootPath: "D:\\work\\demo",
      projectName: "demo",
      detail: "操作：局部替换",
      diffPreview: "-old\n+new",
      timeoutSeconds: 20,
      allowForever: false,
      allowWrite30m: true,
      writeGrantMinutes: 45,
    });
    expect(view.options.map((option) => option.id)).toEqual([
      "allow_once",
      "allow_write_30m",
      "deny",
    ]);
    const timed = optionById(view, "allow_write_30m");
    expect(timed.label).toBe("允许 45 分钟免确认写入");
    expect(timed.label).not.toContain("30");
    expect(timed.impact).toContain("D:\\work\\demo");
    expect(timed.impact).toContain("写入成功");
    expect(timed.impact).toContain("D:\\work\\demo\\src\\deep");
    expect(timed.impact).toContain("命令");
    expect(timed.impact).toContain("读取");
    expect(timed.validity).toContain("45");
    expect(timed.validity).toContain("当前配对");

    const once = optionById(view, "allow_once");
    expect(once.label).toBe("仅本次允许写入");
    expect(once.impact + once.validity).toContain("不签发");
    expect(once.impact + once.validity).toContain("命令");
  });

  it("命令审批：只有仅本次执行与拒绝，说明不继承文件写入或读取许可、命令可触达工作目录以外", () => {
    const view = buildApprovalPromptView({
      operationType: "command",
      title: "Gemini Web MCP 命令执行确认",
      actionLabel: "Gemini Web 请求在本机执行命令",
      targetPath: "D:\\work\\demo",
      projectName: "demo",
      commandPreview: "Remove-Item .\\temp.txt",
      detail: "请仔细核对",
      timeoutSeconds: 15,
      allowForever: false,
      allowWrite30m: false,
      askReason: "命令执行始终逐次确认，文件写入许可不覆盖命令执行",
    });
    expect(view.options.map((option) => option.id)).toEqual(["allow_once", "deny"]);
    const once = optionById(view, "allow_once");
    expect(once.label).toBe("仅本次允许执行");
    const text = once.impact + once.validity;
    expect(text).toContain("工作目录");
    expect(text).toContain("工作目录以外");
    expect(text).toContain("写入");
    expect(text).toContain("读取");
    expect(text).toMatch(/下一次|后续/);
    const deny = optionById(view, "deny");
    expect(deny.label).toBe("拒绝");
    expect(deny.impact + deny.validity).toContain("不执行");
    expect(deny.validity).toContain("不签发");
  });

  it("桥接审批：会话放行只针对当前配对的这一个上游工具，不改变文件与命令权限", () => {
    const view = buildApprovalPromptView({
      operationType: "mcp_bridge",
      title: "Gemini Web MCP 桥接工具审批",
      actionLabel: "Gemini Web 请求调用桥接工具",
      targetPath: "演示服务 (demo-svc) > write_note",
      detail: "桥接服务：演示服务",
      timeoutSeconds: 15,
      allowForever: false,
      allowWrite30m: false,
    });
    const session = optionById(view, "allow_session");
    expect(session.label).toBe("本次会话允许此工具");
    expect(session.impact).toContain("当前配对");
    expect(session.impact).toContain("其他工具");
    expect(session.validity).toContain("服务重启");
  });

  it("倒计时与授权有效期分开表述，并明确区分本机浮窗、本地配对页与网页提示", () => {
    const view = buildApprovalPromptView(readRequest({ timeoutSeconds: 25 }));
    expect(view.countdownText).toContain("25");
    expect(view.countdownText).toContain("超时");
    expect(view.countdownText).toContain("拒绝");
    expect(view.channelNote).toContain("本机");
    expect(view.channelNote).toContain("浮窗");
    expect(view.channelNote).toContain("配对");
    expect(view.channelNote).toContain("连接身份");
    expect(view.channelNote).toContain("Gemini");
    expect(view.channelNote).toContain("Google");
    expect(view.channelNote).toContain("无法观测");
  });

  it("越权或未提供的决定归一化为 prompt_error，人工拒绝、超时与合法选项原样保留", () => {
    expect(normalizeApprovalDecision("allow_session", "command", {})).toBe("prompt_error");
    expect(normalizeApprovalDecision("allow_forever", "command", {})).toBe("prompt_error");
    expect(normalizeApprovalDecision("allow_session", "write", { allowWrite30m: true })).toBe(
      "prompt_error"
    );
    expect(normalizeApprovalDecision("allow_forever", "write", { allowWrite30m: true })).toBe(
      "prompt_error"
    );
    expect(normalizeApprovalDecision("allow_forever", "mcp_bridge", {})).toBe("prompt_error");
    expect(normalizeApprovalDecision("allow_forever", "read", { allowForever: false })).toBe(
      "prompt_error"
    );
    expect(normalizeApprovalDecision("allow_write_30m", "read", { allowForever: true })).toBe(
      "prompt_error"
    );
    expect(normalizeApprovalDecision("not_a_decision", "read", { allowForever: true })).toBe(
      "prompt_error"
    );
    expect(normalizeApprovalDecision(undefined, "read", { allowForever: true })).toBe("prompt_error");

    expect(normalizeApprovalDecision("allow_write_30m", "write", { allowWrite30m: true })).toBe(
      "allow_write_30m"
    );
    expect(normalizeApprovalDecision("allow_session", "mcp_bridge", {})).toBe("allow_session");
    expect(normalizeApprovalDecision("allow_forever", "read", { allowForever: true })).toBe(
      "allow_forever"
    );
    expect(normalizeApprovalDecision("timeout", "command", {})).toBe("timeout");
    expect(normalizeApprovalDecision("deny", "command", {})).toBe("deny");
    expect(normalizeApprovalDecision("prompt_error", "command", {})).toBe("prompt_error");
  });

  it("各选项有效期与收回方式如实对应后端清除规则和界面入口，且无第二人称与作用域误用", () => {
    const rootRead = buildView(
      readRequest({ grantAnchorKind: "project", grantRootPath: "D:\\work\\demo", projectName: "demo" })
    );
    const rootSession = optionById(rootRead, "allow_session");
    expect(rootSession.validity).toContain("清空会话");
    expect(rootSession.validity).toContain("清空所有普通目录授权");
    expect(rootSession.validity).toContain("修改读取策略");
    expect(rootSession.validity).toContain("移除项目");
    expect(rootRead.countdownText).not.toContain("你");

    const bridgeView = buildView({
      operationType: "mcp_bridge",
      title: "桥接审批",
      actionLabel: "调用桥接工具",
      targetPath: "服务 > write_note",
      detail: "桥接",
      timeoutSeconds: 15,
    });
    const bridgeSession = optionById(bridgeView, "allow_session");
    expect(bridgeSession.impact + bridgeSession.validity).toContain("项目上下文");
    expect(bridgeSession.validity).toContain("清空所有普通目录授权");
    expect(bridgeSession.validity).toContain("只读白名单");
    expect(bridgeSession.validity).toContain("服务重启");

    const writeBase = {
      operationType: "write" as const,
      title: "写入确认",
      actionLabel: "修改文件",
      targetPath: "D:\\work\\demo\\sub\\a.ts",
      parentDir: "D:\\work\\demo\\sub",
      grantRootPath: "D:\\work\\demo",
      detail: "写入",
      timeoutSeconds: 15,
      allowWrite30m: true,
      writeGrantMinutes: 40,
    };
    const bareTimed = optionById(buildView({ ...writeBase, writeAnchorKind: "bare" }), "allow_write_30m");
    expect(bareTimed.validity).toContain("授权中心");
    expect(bareTimed.validity).toContain("收回此条临时写入");
    expect(bareTimed.validity).toContain("当前配对");
    expect(bareTimed.validity).toContain("清空所有普通目录授权");
    expect(bareTimed.validity).toContain("服务重启");
    expect(bareTimed.validity).not.toContain("「项目」页收回");

    const projTimed = optionById(
      buildView({ ...writeBase, writeAnchorKind: "project", grantRootPath: "D:\\work\\demo" }),
      "allow_write_30m"
    );
    expect(projTimed.validity).toContain("「项目」页");
    expect(projTimed.validity).toContain("收回此条临时写入");

    const dirTimed = optionById(
      buildView({ ...writeBase, writeAnchorKind: "directory", grantRootPath: "D:\\work\\demo" }),
      "allow_write_30m"
    );
    expect(dirTimed.validity).toContain("「安全与权限」页");
    expect(dirTimed.validity).toContain("收回此条临时写入");
  });

  it("快照保留当时选项的完整说明供回查，但不写入配对短标识", () => {
    const view = buildApprovalPromptView(
      readRequest({
        toolName: "read_file",
        pairingTag: "配对尾号 a1b2c3",
        askReason: "当前配对尚未获得读取授权",
        timeoutSeconds: 18,
      })
    );
    expect(view.pairingTag).toBe("配对尾号 a1b2c3");
    const snapshot = snapshotFromPromptView(view);
    const raw = JSON.stringify(snapshot);
    expect(raw).not.toContain("a1b2c3");
    expect(snapshot.timeoutSeconds).toBe(18);
    expect(snapshot.reason).toContain("尚未获得读取授权");
    expect(snapshot.options).toHaveLength(4);
    expect(snapshot.options[0]).toMatchObject({ id: "allow_once", label: "仅本次允许" });
    expect(snapshot.options[0].impact.length).toBeGreaterThan(0);
    expect(snapshot.options[0].validity.length).toBeGreaterThan(0);
  });
});

import { explainActivity } from "../renderer/src/activityExplanation.js";
import type { ActivityEntry } from "../renderer/src/types.js";
import { buildApprovalPromptView as buildView } from "../src/core/approval-explanation.js";

function promptEntry(overrides: Partial<ActivityEntry> = {}): ActivityEntry {
  return {
    id: "prompt-entry-1",
    timestamp: Date.parse("2026-12-24T10:00:00Z"),
    tool: "write_file",
    operationType: "write",
    target: "D:\\work\\demo\\sub\\a.txt",
    status: "allowed",
    approvalSource: "allow_write_30m",
    waitMs: 2400,
    durationMs: 2500,
    summary: "写入成功 (+1/-0)",
    decision: { verdict: "allowed", effect: { kind: "single" } },
    execution: "succeeded",
    ...overrides,
  };
}

function textOf(explained: ReturnType<typeof explainActivity>, label: string): string {
  return explained.lines.find((line) => line.label === label)?.text ?? "";
}

describe("活动详情回查浮窗当时的说明与选项快照", () => {
  const expiresAt = Date.parse("2026-12-24T10:45:00Z");

  it("限时写入同意记录：回查发起方、询问原因、当时全部选项与所选影响/有效期，且不与当前配置混淆", () => {
    const view = buildView({
      operationType: "write",
      title: "写入确认",
      actionLabel: "修改文件",
      targetPath: "D:\\work\\demo\\sub\\a.txt",
      parentDir: "D:\\work\\demo\\sub",
      grantRootPath: "D:\\work\\demo",
      projectName: "demo",
      detail: "操作：局部替换",
      toolName: "write_file",
      targetScope: "范围标记XYZ：项目内深层目录",
      timeoutSeconds: 22,
      writeGrantMinutes: 45,
      allowWrite30m: true,
      askReason: "项目「demo」写入策略为每次询问，未命中限时写入",
    });
    const snapshot = snapshotFromPromptView(view);
    const explained = explainActivity(
      promptEntry({
        decision: {
          verdict: "allowed",
          effect: { kind: "single" },
          prompt: snapshot,
          issued: { kind: "timed", subject: "D:\\work\\demo", minutes: 45, expiresAt },
        },
      })
    );
    expect(explained.headline).toBe("人工同意");
    expect(explained.incomplete).toBe(false);
    expect(textOf(explained, "发起方")).toContain("write_file");
    expect(textOf(explained, "发起方")).toContain("配对");
    expect(textOf(explained, "发起方")).not.toContain("范围标记XYZ");
    expect(textOf(explained, "目标范围")).toContain("范围标记XYZ");
    expect(textOf(explained, "询问原因")).toContain("项目「demo」写入策略为每次询问");
    const optionsText = textOf(explained, "浮窗选项");
    expect(optionsText).toContain("仅本次允许写入");
    expect(optionsText).toContain("允许 45 分钟免确认写入");
    expect(optionsText).toContain("拒绝");
    expect(optionsText).toContain("写入成功");
    expect(optionsText).toContain("当前配对");
    expect(textOf(explained, "交互渠道")).toContain("本机");
    expect(textOf(explained, "交互渠道")).toContain("配对");
    expect(textOf(explained, "交互渠道")).toContain("Google");
    expect(textOf(explained, "交互渠道")).toContain("无法观测");
    expect(textOf(explained, "作用范围")).toContain("D:\\work\\demo");
    expect(textOf(explained, "时间")).toContain("22 秒");
  });

  it("拒绝与超时的新快照记录：如实说明当时提供的选项、未执行与不留授权", () => {
    const view = buildView({
      operationType: "write",
      title: "写入确认",
      actionLabel: "新建文件",
      targetPath: "D:\\work\\demo\\b.txt",
      parentDir: "D:\\work\\demo",
      grantRootPath: "D:\\work\\demo",
      detail: "操作：新建文件",
      toolName: "write_file",
      timeoutSeconds: 20,
      writeGrantMinutes: 50,
      allowWrite30m: true,
      askReason: "未开启免确认写入",
    });
    const snapshot = snapshotFromPromptView(view);

    const denied = explainActivity(
      promptEntry({
        target: "D:\\work\\demo\\b.txt",
        status: "denied",
        approvalSource: "deny",
        execution: "not_run",
        summary: "用户拒绝写入",
        decision: { verdict: "denied", prompt: snapshot },
      })
    );
    expect(denied.headline).toBe("人工拒绝");
    expect(textOf(denied, "浮窗选项")).toContain("允许 50 分钟免确认写入");
    expect(textOf(denied, "浮窗选项")).toContain("不签发");
    expect(textOf(denied, "作用范围")).toContain("不留存授权");
    expect(textOf(denied, "结果")).toBe("未执行");

    const timedOut = explainActivity(
      promptEntry({
        status: "denied",
        approvalSource: "timeout",
        execution: "not_run",
        summary: "写入审批超时拒绝",
        decision: { verdict: "denied", prompt: snapshot },
      })
    );
    expect(timedOut.headline).toBe("超时拒绝");
    expect(textOf(timedOut, "浮窗选项")).toContain("20");
    expect(textOf(timedOut, "浮窗选项")).toContain("未在");
    expect(textOf(timedOut, "作用范围")).toContain("不留存授权");
  });

  it("较早版本只记了 timeoutSeconds 的弹窗记录不编造当时选项与分钟数，仍给出渠道区分", () => {
    const explained = explainActivity(
      promptEntry({
        tool: "run_command",
        operationType: "command",
        approvalSource: "allow_once",
        decision: {
          verdict: "allowed",
          effect: { kind: "single" },
          prompt: { timeoutSeconds: 15 },
        },
      })
    );
    expect(textOf(explained, "浮窗选项")).toContain("未保存");
    expect(textOf(explained, "浮窗选项")).not.toContain("分钟免确认写入");
    expect(textOf(explained, "交互渠道")).toContain("配对");
    expect(textOf(explained, "交互渠道")).toContain("Google");
  });

  it("历史矛盾记录（来源代码是放行选项但判定结论为拒绝）不显示为人工同意", () => {
    const explained = explainActivity(
      promptEntry({
        tool: "run_command",
        operationType: "command",
        status: "denied",
        approvalSource: "allow_session",
        execution: "not_run",
        summary: "命令仅支持单次确认，未获得「仅本次允许」",
        decision: { verdict: "denied", prompt: { timeoutSeconds: 15 } },
      })
    );
    expect(explained.headline).not.toBe("人工同意");
    expect(textOf(explained, "作用范围")).toContain("不留存");
    expect(textOf(explained, "结果")).toBe("未执行");
  });

  it("弹窗异常或未收到有效选择记为「未获有效审批决定」，不误写成用户主动拒绝", () => {
    const view = buildView({
      operationType: "read",
      title: "读取授权",
      actionLabel: "读取目录",
      targetPath: "D:\\work\\demo",
      detail: "读取",
      toolName: "read_file",
      timeoutSeconds: 15,
      allowForever: true,
      askReason: "未命中读取授权",
    });
    const snapshot = snapshotFromPromptView(view);
    const explained = explainActivity(
      promptEntry({
        operationType: "read",
        tool: "read_file",
        status: "denied",
        approvalSource: "prompt_error",
        execution: "not_run",
        summary: "审批弹窗未返回有效决定，按拒绝处理",
        decision: { verdict: "denied", prompt: snapshot },
      })
    );
    expect(explained.headline).toBe("未获有效审批决定");
    expect(textOf(explained, "判定来源")).not.toContain("用户在桌面审批浮窗选择「拒绝」");
    expect(textOf(explained, "判定来源")).toContain("有效");
    expect(textOf(explained, "浮窗选项")).toContain("未收到有效");
    expect(textOf(explained, "作用范围")).toContain("不留存授权");
    expect(textOf(explained, "结果")).toBe("未执行");
  });

  it.runIf(process.platform === "win32")(
    "WinForms 降级 prompter 对脚本故障与越权输出返回 prompt_error，对合法选择原样返回",
    async () => {
      const { WindowsPopupPrompter } = await import("../src/approval/popup.js");
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-winforms-stub-"));
      tempDirs.push(dir);
      const garbagePs1 = path.join(dir, "garbage.ps1");
      const unofferedPs1 = path.join(dir, "unoffered.ps1");
      const okPs1 = path.join(dir, "ok.ps1");
      fs.writeFileSync(garbagePs1, "Write-Output 'not-json'\n", "utf8");
      fs.writeFileSync(unofferedPs1, 'Write-Output \'{"decision":"allow_session"}\'\n', "utf8");
      fs.writeFileSync(okPs1, 'Write-Output \'{"decision":"allow_once"}\'\n', "utf8");

      const cmdBase = {
        operationType: "command" as const,
        title: "命令确认",
        actionLabel: "执行命令",
        targetPath: dir,
        detail: "核对命令",
        timeoutSeconds: 10,
      };
      expect(await new WindowsPopupPrompter(garbagePs1).ask(cmdBase)).toBe("prompt_error");
      expect(await new WindowsPopupPrompter(unofferedPs1).ask(cmdBase)).toBe("prompt_error");
      expect(await new WindowsPopupPrompter(okPs1).ask(cmdBase)).toBe("allow_once");
      expect(
        await new WindowsPopupPrompter(unofferedPs1).ask({
          ...cmdBase,
          operationType: "read",
          allowForever: true,
        })
      ).toBe("allow_session");
    },
    20000
  );
});

describe("审批浮窗英文输出：无中文残留且判定语义与中文一致", () => {
  const NO_CJK = /[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/;

  function expectNoChinese(text: string): void {
    expect(text, `应无未翻译中文残留：${text.slice(0, 80)}`).not.toMatch(NO_CJK);
  }

  function expectViewFullyEnglish(view: ReturnType<typeof buildApprovalPromptView>): void {
    expectNoChinese(view.originText);
    expectNoChinese(view.targetScopeText);
    expectNoChinese(view.reasonText);
    expectNoChinese(view.countdownText);
    expectNoChinese(view.channelNote);
    for (const option of view.options) {
      expectNoChinese(option.label);
      expectNoChinese(option.impact);
      expectNoChinese(option.validity);
    }
  }

  const operationRequests: Array<[ApprovalPromptRequest["operationType"], ApprovalPromptRequest]> = [
    ["read", readRequest({ toolName: "read_file", projectName: "demo", grantAnchorKind: "project", grantRootPath: "D:\work\demo" })],
    ["write", readRequest({
      operationType: "write",
      allowForever: false,
      allowWrite30m: true,
      toolName: "write_file",
      writeGrantMinutes: 30,
      grantRootPath: "D:\work\demo",
      parentDir: "D:\work\demo\src",
      writeAnchorKind: "project",
      projectName: "demo",
    })],
    ["command", readRequest({ operationType: "command", allowForever: false, toolName: "run_command" })],
    ["mcp_bridge", readRequest({ operationType: "mcp_bridge", allowForever: false, allowWrite30m: false, toolName: "search" })],
  ];

  it("四类操作在英文下的完整视图（发起方/范围/原因/倒计时/渠道/全部选项）无中文残留", () => {
    for (const [operationType, request] of operationRequests) {
      const view = buildApprovalPromptView(request, "en-US");
      expect(view.options.map((option) => option.id)).toEqual(
        buildApprovalPromptView(request, "zh-CN").options.map((option) => option.id)
      );
      expect(view.options.map((option) => option.tone)).toEqual(
        buildApprovalPromptView(request, "zh-CN").options.map((option) => option.tone)
      );
      expectViewFullyEnglish(view);
      expect(operationType).toBeDefined();
    }
  });

  it("英文与中文视图的选项集合与放行判定语义完全一致", () => {
    for (const [, request] of operationRequests) {
      const zhView = buildApprovalPromptView(request, "zh-CN");
      const enView = buildApprovalPromptView(request, "en-US");
      expect(enView.timeoutSeconds).toBe(zhView.timeoutSeconds);
      expect(enView.options.map((option) => option.id)).toEqual(zhView.options.map((option) => option.id));
      // 分别按英文视图与中文视图各自求值判定语义，防止语言参数泄漏进判定路径。
      const zhAllowed = zhView.options.map((option) =>
        isApprovalAllowedForOperation(option.id, request.operationType, request)
      );
      const enAllowed = enView.options.map((option) =>
        isApprovalAllowedForOperation(option.id, request.operationType, request)
      );
      expect(enAllowed).toEqual(zhAllowed);
      const zhNormalized = zhView.options.map((option) =>
        normalizeApprovalDecision(option.id, request.operationType, request)
      );
      const enNormalized = enView.options.map((option) =>
        normalizeApprovalDecision(option.id, request.operationType, request)
      );
      expect(enNormalized).toEqual(zhNormalized);
      expect(zhAllowed.every((allowed) => typeof allowed === "boolean")).toBe(true);
      expect(normalizeApprovalDecision("allow_session", "command", {})).toBe("prompt_error");
      expect(normalizeApprovalDecision("timeout", "command", {})).toBe("timeout");
    }
  });

  it("缺省语言回退中文：无语言参数与显式 zh-CN 输出完全一致", () => {
    for (const [, request] of operationRequests) {
      expect(buildApprovalPromptView(request)).toEqual(buildApprovalPromptView(request, "zh-CN"));
    }
  });

  it("英文倒计时与渠道说明无中文残留，中文常量保持既有内容", () => {
    expectNoChinese(formatApprovalCountdownLabel(9, 15, "en-US"));
    expect(formatApprovalCountdownLabel(9, 15)).toBe(
      "审批等待剩余 9 秒（上限 15 秒），超时自动拒绝且不留授权"
    );
    for (const point of approvalChannelPoints("en-US")) {
      expectNoChinese(point.label);
      expectNoChinese(point.text);
    }
    expectNoChinese(approvalChannelNote("en-US"));
    expect(approvalChannelNote()).toBe(APPROVAL_CHANNEL_NOTE);
    expect(approvalChannelPoints()).toEqual(APPROVAL_CHANNEL_POINTS);
  });

  it("英文浮窗快照结构与中文一致，正文随语言输出", () => {
    const [, request] = operationRequests[0]!;
    const enSnapshot = snapshotFromPromptView(buildApprovalPromptView(request, "en-US"));
    const zhSnapshot = snapshotFromPromptView(buildApprovalPromptView(request, "zh-CN"));
    expect(Object.keys(enSnapshot).sort()).toEqual(Object.keys(zhSnapshot).sort());
    expect(enSnapshot.options?.map((option) => option.id)).toEqual(
      zhSnapshot.options?.map((option) => option.id)
    );
    expectNoChinese(enSnapshot.origin ?? "");
    expectNoChinese(enSnapshot.reason ?? "");
    expectNoChinese(enSnapshot.targetScope ?? "");
  });

  it("英文限时写入的有效期说明按锚定类型区分且无中文残留", () => {
    const base: Partial<ApprovalPromptRequest> = {
      operationType: "write",
      allowForever: false,
      allowWrite30m: true,
      toolName: "write_file",
      writeGrantMinutes: 45,
      parentDir: "D:\work\demo\src",
    };
    for (const writeAnchorKind of ["project", "directory", "bare"] as const) {
      const option = optionById(
        buildApprovalPromptView(
          readRequest({ ...base, writeAnchorKind, grantRootPath: "D:\work\demo" }),
          "en-US"
        ),
        "allow_write_30m"
      );
      expect(option.label).toContain("45");
      expectNoChinese(option.label);
      expectNoChinese(option.impact);
      expectNoChinese(option.validity);
    }
  });

  it("无头降级弹窗英文文本无中文残留且包含本地化栏目", () => {
    const request = readRequest({
      operationType: "command",
      allowForever: false,
      toolName: "run_command",
      detail: "Review the working directory and the full command text carefully.",
    });
    const view = buildApprovalPromptView(request, "en-US");
    const text = buildFallbackPromptText(request, view, "en-US");
    expectNoChinese(text);
    expect(text).toContain("Origin:");
    expect(text).toContain("Target scope:");
    expect(text).toContain("Why asked:");
    expect(text).toContain("Valid for:");
    const zhText = buildFallbackPromptText(request, view);
    expect(zhText).toContain("发起方：");
    expect(zhText).toContain("目标范围：");
  });
});

describe("多场景审批弹窗演练预览构造", () => {
  it("支持 4 种审批环节且未知场景回退为 read", () => {
    expect(APPROVAL_PREVIEW_SCENARIOS).toEqual(["read", "write", "command", "mcp_bridge"]);
    expect(normalizeApprovalPreviewScenario("write")).toBe("write");
    expect(normalizeApprovalPreviewScenario("command")).toBe("command");
    expect(normalizeApprovalPreviewScenario("mcp_bridge")).toBe("mcp_bridge");
    expect(normalizeApprovalPreviewScenario("invalid")).toBe("read");
    expect(normalizeApprovalPreviewScenario(undefined)).toBe("read");
  });

  it("4 种预览场景均标记无副作用且具备对应选项与预览区块", () => {
    const readReq = buildApprovalPreviewRequest("read", {
      timeoutSeconds: 18,
      writeGrantMinutes: 45,
      sampleRootPath: "D:\\Demo\\sample-app",
    });
    expect(readReq.isTestPreview).toBe(true);
    expect(readReq.operationType).toBe("read");
    expect(readReq.allowForever).toBe(true);
    expect(readReq.targetPath).toBe("D:\\Demo\\sample-app");
    expect(buildApprovalPromptView(readReq).options.map((o) => o.id)).toEqual([
      "allow_once",
      "allow_forever",
      "allow_session",
      "deny",
    ]);

    const writeReq = buildApprovalPreviewRequest("write", {
      timeoutSeconds: 18,
      writeGrantMinutes: 45,
      sampleRootPath: "D:\\Demo\\sample-app",
    });
    expect(writeReq.isTestPreview).toBe(true);
    expect(writeReq.operationType).toBe("write");
    expect(writeReq.allowWrite30m).toBe(true);
    expect(writeReq.writeGrantMinutes).toBe(45);
    expect(writeReq.diffPreview).toContain("@@");
    expect(writeReq.targetPath).toBe("D:\\Demo\\sample-app\\src\\config.ts");
    const writeView = buildApprovalPromptView(writeReq);
    expect(writeView.options.map((o) => o.id)).toEqual(["allow_once", "allow_write_30m", "deny"]);
    expect(optionById(writeView, "allow_write_30m").label).toContain("45");

    const commandReq = buildApprovalPreviewRequest("command", {
      sampleRootPath: "D:\\Demo\\sample-app",
    });
    expect(commandReq.isTestPreview).toBe(true);
    expect(commandReq.operationType).toBe("command");
    expect(commandReq.commandPreview).toBeTruthy();
    expect(buildApprovalPromptView(commandReq).options.map((o) => o.id)).toEqual([
      "allow_once",
      "deny",
    ]);

    const bridgeReq = buildApprovalPreviewRequest("mcp_bridge");
    expect(bridgeReq.isTestPreview).toBe(true);
    expect(bridgeReq.operationType).toBe("mcp_bridge");
    expect(bridgeReq.argsPreview).toContain("example-org");
    expect(buildApprovalPromptView(bridgeReq).options.map((o) => o.id)).toEqual([
      "allow_once",
      "allow_session",
      "deny",
    ]);
  });

  it("英文预览场景无中文残留", () => {
    const assertNoChinese = (text: string) => expect(text).not.toMatch(/[\u4e00-\u9fff]/);
    for (const scenario of APPROVAL_PREVIEW_SCENARIOS) {
      const req = buildApprovalPreviewRequest(scenario, {
        locale: "en-US",
        timeoutSeconds: 20,
        writeGrantMinutes: 30,
      });
      assertNoChinese(req.title);
      assertNoChinese(req.actionLabel);
      assertNoChinese(req.detail);
      if (req.targetScope) assertNoChinese(req.targetScope);
      if (req.askReason) assertNoChinese(req.askReason);
      if (req.originDetail) assertNoChinese(req.originDetail);
      const view = buildApprovalPromptView(req, "en-US");
      assertNoChinese(view.originText);
      assertNoChinese(view.targetScopeText);
      assertNoChinese(view.reasonText);
    }
  });
});
