import { describe, expect, it } from "vitest";
import {
  describePromptRefusalSummary,
  type ApprovalOperationType,
} from "../src/core/approval-explanation.js";
import {
  GeminiQuotaError,
  parseGeminiCookieInput,
} from "../src/core/gemini-quota.js";
import { formatQuotaErrorText } from "../src/core/quota-error-text.js";
import { translate, type TranslationKey, type TranslationVars } from "../src/core/i18n.js";
import { UserConfigStore } from "../src/core/user-config.js";
import {
  UserFacingError,
  localizeUserFacingError,
  type UserFacingErrorCode,
} from "../src/core/user-facing-errors.js";
import {
  formatActivitySummary,
  formatActivityTarget,
  formatTailscaleIssues,
  formatPublicProbeError,
} from "../renderer/src/utils/localeMessages.js";
import { buildAgentSetupPrompt } from "../renderer/src/utils/agentSetupPrompt.js";
import { explainActivity } from "../renderer/src/activityExplanation.js";
import { buildTrayQuotaContent } from "../src/electron/tray-content.js";
import type { ActivityEntry, TailscaleDiagnostics } from "../renderer/src/types.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { McpBridgeView } from "../renderer/src/views/McpBridgeView.js";
import { AuthorizationCenterView } from "../renderer/src/views/AuthorizationCenterView.js";
import { I18nProvider } from "../renderer/src/i18n.js";

const NO_CJK = /[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/;

function expectEnglish(text: string): void {
  expect(text, `应无未翻译中文或全角标点残留：${text}`).not.toMatch(NO_CJK);
}

describe("核心页面动态文案英文输出不残留中文", () => {
  it("在授权中心双语展示临时操控许可、配对短标识和撤销操作", () => {
    const snapshot = {
      authConnections: { connections: [], unattributedTokens: [], tokenCount: 0, refreshTokenCount: 0 },
      mcpBridges: { servers: [{ id: "desk", name: "Studio" }] },
      desktopPermissions: {
        inspectionConfigured: true,
        pairings: [{ id: "abcdefgh-full-pairing", tag: "abcdefgh" }],
        observations: [],
        grant: { id: "grant", serverId: "desk", pairingTag: "abcdefgh", expiresAt: Date.now() + 60_000 },
      },
    } as unknown as React.ComponentProps<typeof AuthorizationCenterView>["snapshot"];
    const render = (locale: "zh-CN" | "en-US") => renderToStaticMarkup(
      React.createElement(I18nProvider, {
        locale,
        children: React.createElement(AuthorizationCenterView, {
          snapshot, onOpenExternal() {}, onOpenProjects() {},
          onRevokeToken: async () => true, onRevokeConnection: async () => true,
          onRevokeAllTokens: async () => {}, onRevokeDirectoryGrant: async () => {},
          onRevokeDirectoryGrantWrite: async () => {}, onRevokeTimedWriteGrant: async () => {},
          onRevokeProjectSessionReadGrant: async () => {}, onRevokeBridgeSessionGrant: async () => {},
          onClearSessionDirectoryGrants: async () => {}, onClearApprovals: async () => {},
          onClearBridgeSessionGrants: async () => {},
        }),
      })
    );
    const zh = render("zh-CN");
    const en = render("en-US");
    expect(zh).toContain("临时操控许可");
    expect(en).toContain("Timed desktop control grant");
    expect(en).toContain("Revoke control grant");
    expect(en).toContain("abcdefgh");
    expect(en).toContain("Studio");
    expect(en).not.toContain("abcdefgh-full-pairing");
    expectEnglish(en);
  });

  it("在桥接页双语显示桌面预设和工具分层", () => {
    const snapshot = {
      projects: [],
      mcpBridges: { servers: [], enabledCount: 0, connectedCount: 0, sessionGrantsCount: 0 },
    } as unknown as React.ComponentProps<typeof McpBridgeView>["snapshot"];
    const render = (locale: "zh-CN" | "en-US") => renderToStaticMarkup(
      React.createElement(I18nProvider, {
        locale,
        children: React.createElement(McpBridgeView, { snapshot, onNotify() {}, onCopy() {} }),
      })
    );
    const zh = render("zh-CN");
    expect(zh).toContain("配置桌面操控预设");
    expect(zh).toContain("只读观察");
    const en = render("en-US");
    expect(en).toContain("Configure desktop control preset");
    expect(en).toContain("Read-only observation");
    expect(en).toContain("uvx windows-mcp serve");
    expect(en).toContain("PowerShell, FileSystem, Registry, Process");
    expectEnglish(en);
  });
  it("Tailscale 诊断按问题代码渲染英文，中文按代码对应原文案", () => {
    const codes: TailscaleDiagnostics["issueCodes"] = [
      "cli_missing",
      "offline",
      "no_dns",
      "no_https",
      "no_funnel_acl",
      "status_error",
    ];
    const en = formatTailscaleIssues(
      {
        issueCodes: codes,
        statusErrorDetail: "exit status 1",
        issues: ["不应显示的旧中文"],
      },
      (key, vars) => {
        return translateForTest("en-US", key, vars);
      }
    );
    expect(en).toHaveLength(codes.length);
    for (const message of en) expectEnglish(message);
    expect(en[en.length - 1]).toContain("exit status 1");

    const zh = formatTailscaleIssues(
      { issueCodes: ["cli_missing", "status_error"], statusErrorDetail: "", issues: [] },
      (key, vars) => translateForTest("zh-CN", key, vars)
    );
    expect(zh[0]).toContain("未检测到 Tailscale CLI");
    expect(zh[1]).toContain("读取 Tailscale 状态失败");
  });

  it("公网探测失败按错误代码渲染英文，保留状态码与明细", () => {
    const cases = [
      { errorCode: "no_public_url", error: "旧中文" },
      { errorCode: "http_404", status: 404, errorDetail: "404", error: "旧中文" },
      { errorCode: "http_bad_gateway", status: 503, errorDetail: "503", error: "旧中文" },
      { errorCode: "http_other", status: 500, errorDetail: "500", error: "旧中文" },
      { errorCode: "timeout", errorDetail: "The operation timed out", error: "旧中文" },
      { errorCode: "tls", errorDetail: "certificate error", error: "旧中文" },
      { errorCode: "dns", errorDetail: "ENOTFOUND", error: "旧中文" },
      { errorCode: "refused", errorDetail: "ECONNREFUSED", error: "旧中文" },
      { errorCode: "unknown", errorDetail: "boom", error: "旧中文" },
      { errorCode: "service_mismatch", errorDetail: "mismatch", error: "旧中文" },
    ];
    for (const sample of cases) {
      const en = formatPublicProbeError(sample, (key, vars) => translateForTest("en-US", key, vars));
      expectEnglish(en);
      expect(en).not.toBe(sample.error);
    }
    expect(
      formatPublicProbeError(
        { errorCode: "http_bad_gateway", status: 503, errorDetail: "503", error: "旧中文" },
        (key, vars) => translateForTest("en-US", key, vars)
      )
    ).toContain("503");
    expect(
      formatPublicProbeError(
        { errorCode: "dns", errorDetail: "ENOTFOUND", error: "旧中文" },
        (key, vars) => translateForTest("zh-CN", key, vars)
      )
    ).toContain("ENOTFOUND");
  });

  it("额度错误码覆盖 Cookie 解析失败并输出英文", () => {
    const grab = (input: string) => {
      try {
        parseGeminiCookieInput(input);
        throw new Error("should have thrown");
      } catch (err) {
        expect(err).toBeInstanceOf(GeminiQuotaError);
        return err as GeminiQuotaError;
      }
    };
    expect(grab("").code).toBe("cookie_empty");
    expect(grab("curl -H 'Accept: */*' https://example.test").code).toBe("cookie_curl_missing");
    expect(grab("not-a-cookie").code).toBe("cookie_format");
    expect(grab("NID=123; SOCS=abc").code).toBe("cookie_missing_psid");

    for (const errorCode of [
      "cookie_empty",
      "cookie_curl_missing",
      "cookie_format",
      "cookie_missing_psid",
      "cookie_missing",
      "cookie_invalid",
      "cookie_expired",
      "auth_expired",
      "usage_unavailable",
      "parse_failed",
      "response_no_windows",
    ]) {
      const en = formatQuotaErrorText({ errorCode, errorAttempts: 3 }, "en-US");
      expectEnglish(en);
      expect(en).toContain("3 consecutive attempts");
    }
    expectEnglish(formatQuotaErrorText({ errorCode: "usage_timeout", errorDetail: "upstream" }, "en-US"));
    expectEnglish(formatQuotaErrorText({ errorCode: "usage_timeout" }, "en-US"));
    const zh = formatQuotaErrorText({ errorCode: "cookie_expired", errorAttempts: 2 }, "zh-CN");
    expect(zh).toContain("Cookie 已过期");
    expect(zh).toContain("已连续尝试 2 次失败");
  });

  it("托盘额度失败提示在英文下不残留中文", () => {
    const en = buildTrayQuotaContent(
      {
        quota: {
          status: "error",
          windows: [],
          updatedAt: null,
          errorMessage: "旧中文",
          errorCode: "auth_expired",
          errorAttempts: 2,
        },
      },
      "en-US"
    );
    expectEnglish(JSON.stringify(en));
    expect(en.items[0]!.label).toContain("Gemini Web sign-in has expired");
    expect(en.items[0]!.label).toContain("2 consecutive attempts");
  });

  it("审批拒绝摘要按语言输出：英文四类操作与三种结果均无中文残留，缺省保持中文", () => {
    const operations: ApprovalOperationType[] = ["read", "write", "command", "mcp_bridge"];
    for (const op of operations) {
      for (const decision of ["timeout", "deny", "prompt_error"] as const) {
        const en = describePromptRefusalSummary(decision, op, "en-US");
        expectEnglish(en);
        expect(describePromptRefusalSummary(decision, op)).toBe(
          describePromptRefusalSummary(decision, op, "zh-CN")
        );
      }
    }
    expect(describePromptRefusalSummary("timeout", "read")).toBe("审批超时自动拒绝");
    expect(describePromptRefusalSummary("deny", "write")).toBe("用户拒绝写入");
    expect(describePromptRefusalSummary("prompt_error", "command")).toContain("未返回有效决定");
  });

  it("活动判定说明英文输出覆盖全部来源与浮窗选项快照且无中文残留", () => {
    const base: ActivityEntry = {
      id: "entry-1",
      timestamp: Date.parse("2026-12-24T10:00:00Z"),
      tool: "read_file",
      operationType: "read",
      target: "D:\\work\\demo",
      status: "allowed",
      approvalSource: "allow_once",
      waitMs: 1200,
      durationMs: 1500,
      summary: "ok",
      decision: { verdict: "allowed", effect: { kind: "single" } },
      execution: "succeeded",
    };
    const sources = [
      "project_read_auto",
      "project_write_auto",
      "mcp_bridge_auto",
      "mcp_bridge_read_auto",
      "skill_whitelist",
      "skill_manual",
      "global_context",
      "command_output",
      "bridge_catalog",
      "directory_read_forever",
      "directory_read_session",
      "project_read_session",
      "write_30m_cached",
      "mcp_bridge_session",
      "allow_once",
      "allow_session",
      "allow_forever",
      "allow_write_30m",
      "deny",
      "timeout",
      "prompt_error",
      "redline",
      "redline_custom",
      "project_policy",
      "mcp_bridge_disabled",
      "skill_disabled",
      "not_decided",
      "cached",
      "mcp_bridge_busy",
      "mcp_bridge_error",
    ];
    for (const approvalSource of sources) {
      const explained = explainActivity(
        {
          ...base,
          approvalSource,
          projectName: "demo",
          decision: {
            verdict: approvalSource === "deny" || approvalSource === "redline" ? "denied" : "allowed",
            effect: { kind: "single" },
            issued:
              approvalSource === "allow_session"
                ? { kind: "session", subject: "D:\\work\\demo" }
                : approvalSource === "allow_forever"
                  ? { kind: "standing", subject: "D:\\work\\demo", anchor: "directory" }
                  : approvalSource === "allow_write_30m"
                    ? { kind: "timed", subject: "D:\\work\\demo", minutes: 30, expiresAt: Date.parse("2026-12-24T10:30:00Z") }
                    : undefined,
          },
        },
        "en-US"
      );
      expectEnglish(explained.headline);
      for (const line of explained.lines) {
        expectEnglish(line.label);
        expectEnglish(line.text);
      }
    }

    const promptExplained = explainActivity(
      {
        ...base,
        approvalSource: "allow_write_30m",
        decision: {
          verdict: "allowed",
          effect: { kind: "single" },
          prompt: {
            timeoutSeconds: 22,
            origin: "Local approval popup · Tool: write_file",
            reason: "Write policy requires confirmation",
            targetScope: "Target file: D:\\work\\demo\\a.txt",
            options: [
              {
                id: "allow_once",
                label: "Allow once",
                impact: "Write this file only.",
                validity: "This call only.",
              },
              {
                id: "allow_write_30m",
                label: "Allow 30 minutes of confirmation-free writes",
                impact: "Allows writes under D:\\work\\demo for 30 minutes.",
                validity: "Valid for 30 minutes after a successful write.",
              },
              {
                id: "deny",
                label: "Deny",
                impact: "No write occurs.",
                validity: "No grant retained.",
              },
            ],
          },
          issued: { kind: "timed", subject: "D:\\work\\demo", minutes: 30, expiresAt: Date.parse("2026-12-24T10:30:00Z") },
        },
      },
      "en-US"
    );
    expectEnglish(promptExplained.headline);
    for (const line of promptExplained.lines) {
      expectEnglish(line.label);
      expectEnglish(line.text);
    }

    const legacy = explainActivity(
      { ...base, approvalSource: "cached", decision: undefined, execution: undefined },
      "en-US"
    );
    expect(legacy.incomplete).toBe(true);
    expectEnglish(legacy.headline);
    expectEnglish(legacy.lines[0]!.text);
  });

  it("Agent 自动配置提示词按语言输出英文且保留安全红线", () => {
    const snapshot = {
      host: "127.0.0.1",
      port: 48800,
      publicBaseUrl: null,
      config: { domainMode: "tailscale-auto" },
      tailscale: null,
    } as unknown as Parameters<typeof buildAgentSetupPrompt>[0];
    const en = buildAgentSetupPrompt(snapshot, "en-US");
    expectEnglish(en);
    expect(en).toContain("tailscale funnel --bg --https=443 http://127.0.0.1:48800");
    expect(en).toContain("Never run `tailscale funnel reset`");
    const zh = buildAgentSetupPrompt(snapshot);
    expect(zh).toContain("必须遵守的安全红线");
  });

  it("配置与路径错误按当前语言本地化，底层中文消息保持兼容", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-i18n-error-"));
    try {
      const store = new UserConfigStore(dir);
      let thrown: unknown;
      try {
        store.update({ domainMode: "custom", customPublicUrl: "" });
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(UserFacingError);
      expect((thrown as UserFacingError).code).toBe("config.customUrlRequired");
      const en = localizeUserFacingError(thrown, "en-US", "fallback");
      expectEnglish(en);
      expect(en).toContain("custom domain");

      const codes: UserFacingErrorCode[] = [
        "config.invalidProtocol",
        "config.loopbackOnly",
        "config.customUrlRequired",
        "path.driveRoot",
        "path.systemDir",
        "path.credentialDir",
        "path.sensitiveEntry",
        "path.customRule",
        "path.blocked",
        "project.alreadyProject",
        "skill.notFound",
      ];
      for (const code of codes) {
        const localized = localizeUserFacingError(
          new UserFacingError(code, "兼容中文消息", {
            detail: "C:\\secret",
            pattern: "secret",
            name: "demo",
            key: "demo-skill",
          }),
          "en-US",
          "fallback"
        );
        expectEnglish(localized);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("活动列表中的系统工具摘要、拦截说明与截断目标在英文模式下完整本地化且无中文残留", () => {
    const samples = [
      "返回全局提示词、3 个已登记项目与 12 个已启用技能",
      "加载项目上下文（含 2 个仓库规范文件、1 个已启用技能）",
      "列出 18 项",
      "读取第 1-120/480 行",
      '模式 "src/**/*.ts" 命中 42 个文件',
      '模式 "src/**/*.ts" 命中 100 个文件（已达上限，结果已截断）',
      '搜索 "locale" 命中 15 处',
      '搜索 "locale" 命中 60 处（已达上限，结果已截断）',
      "写入成功 (+12/-3)",
      "局部替换 2 处（精确匹配，+4/-2）",
      "局部替换 1 处（忽略行尾空白匹配，+1/-1）",
      "exit=1 (30000ms)（超时后被终止）",
      "exit=null (820ms)（连接中断后被终止）",
      "列出 5 个已启用技能",
      "列出 2 个已启用技能（关键词：git）",
      "读取技能「deploy」（允许主动调用）正文 第 1-40/40 行",
      "读取技能「deploy」（仅手动调用）references/guide.md 第 1-20/80 行",
      "列出 6 个桥接工具",
      "桥接工具调用成功",
      "桥接上游工具返回错误",
      "桥接服务不存在：github",
      "桥接服务「GitHub」未启用，拒绝调用",
      "桥接服务「Fixture」已禁用工具「read_status」",
      "桌面操控审批与窗口防护尚未接入，已拦截调用",
      "命中敏感红线",
      "工作目录命中敏感红线",
      "禁止直接访问或授权磁盘根目录，请指定具体的项目或子目录。",
      "系统受保护目录不可访问：C:\\Windows\\System32",
      "敏感凭据目录受内置红线保护：/home/<user>/.ssh",
      "敏感文件或目录受内置红线保护：C:\\repo\\.env",
      "路径命中自定义敏感屏蔽规则（*.secret）：C:\\repo\\api.secret",
      "项目「Demo」已在桌面中枢设为「禁止读取」",
      "项目「Demo」已在桌面中枢设为「禁止写入」",
      "项目「Demo」已在桌面中枢设为「禁止执行命令」",
      "用户拒绝写入",
      "审批超时自动拒绝",
      "工具已返回，但未报告权限判定",
      "目录不存在",
      "文件版本冲突（expectedSha256 与磁盘最新内容不一致），请先重新 read_file",
    ];

    for (const raw of samples) {
      const en = formatActivitySummary(raw, "en-US");
      expectEnglish(en);
      expect(en).not.toBe(raw);
      expect(formatActivitySummary(raw, "zh-CN")).toBe(raw);
    }

    // 审批拒绝摘要支持英文历史记录切回中文时双向还原
    const enDeny = describePromptRefusalSummary("deny", "write", "en-US");
    expect(formatActivitySummary(enDeny, "zh-CN")).toBe(
      describePromptRefusalSummary("deny", "write", "zh-CN")
    );

    expectEnglish(formatActivityTarget("(未记录目标)", "en-US"));
    expectEnglish(formatActivityTarget("C:\\repo > echo hi …（已截断，共 5000 字符）", "en-US"));
    expectEnglish(formatActivityTarget("C:\\repo\\file …（已截断）", "en-US"));

    // 判定说明中内嵌的失败/未进入判定摘要在英文模式下也应无中文残留
    const failedEntry: ActivityEntry = {
      id: "act-failed-zh",
      timestamp: Date.now(),
      tool: "call_bridged_tool",
      operationType: "mcp_bridge",
      target: "github > list_issues",
      status: "error",
      approvalSource: "mcp_bridge_auto",
      waitMs: 0,
      summary: "桥接上游工具返回错误",
      execution: "failed",
      decision: { verdict: "allowed", effect: { kind: "standing" } },
    };
    const explained = explainActivity(failedEntry, "en-US");
    expectEnglish(explained.headline);
    for (const line of explained.lines) {
      expectEnglish(line.label);
      expectEnglish(line.text);
    }
  });
});

function translateForTest(
  locale: "zh-CN" | "en-US",
  key: TranslationKey,
  vars?: TranslationVars
): string {
  return translate(locale, key, vars);
}
