import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { HubService } from "../src/core/hub-service.js";
import { translate, type TranslationKey } from "../src/core/i18n.js";
import {
  createPromptViewTranslator,
  formatDraftActionError,
  formatDraftConflictReason,
  formatDraftFieldChangeLabel,
  formatDraftFieldValue,
  formatDraftScopeDescription,
  formatDraftTargetLabel,
  formatInspectionDetail,
  formatModuleSourceKindLabel,
  formatPromptModuleScopeLabel,
  formatRollbackError,
  formatSectionIssuesSummary,
  formatSourceHealthWarning,
} from "../src/core/prompt-view-text.js";
import { findContextConflicts, type ContextConflictSection } from "../src/core/context-conflicts.js";
import type { ApprovalDecision, ApprovalPromptRequest, ApprovalPrompter } from "../src/approval/popup.js";

const NO_CJK = /[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/;

function expectEnglish(text: string): void {
  expect(text, `应无未翻译中文或全角标点残留：${text}`).not.toMatch(NO_CJK);
}

class DenyPrompter implements ApprovalPrompter {
  async ask(_request: ApprovalPromptRequest): Promise<ApprovalDecision> {
    return "deny";
  }
}

function makeTempDir(prefix = "gemini-bilingual-prompts-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("规范模块与草稿动态文案的渲染层纯映射", () => {
  const en = createPromptViewTranslator("en-US");
  const zh = createPromptViewTranslator("zh-CN");
  const resolveProject = (id: string) =>
    id === "proj-1" ? { name: "Alpha", rootPath: "C:/code/alpha" } : undefined;

  it("模块来源类别与作用范围按语言输出，英文无中文残留", () => {
    for (const kind of ["global_prompt", "project_prompt", "file_copy", "file_reference", "custom"]) {
      expectEnglish(formatModuleSourceKindLabel(kind, en));
    }
    expect(formatModuleSourceKindLabel("global_prompt", zh)).toBe("原全局提示词");
    expect(formatModuleSourceKindLabel("unknown", zh)).toBe("自定义规范模块");

    expectEnglish(formatPromptModuleScopeLabel("global", null, resolveProject, en));
    expectEnglish(formatPromptModuleScopeLabel("projects", null, resolveProject, en));
    expectEnglish(formatPromptModuleScopeLabel("project", "proj-1", resolveProject, en));
    expectEnglish(formatPromptModuleScopeLabel("project", "proj-missing", resolveProject, en));
    expect(formatPromptModuleScopeLabel("project", "proj-1", resolveProject, zh)).toBe(
      "项目：Alpha（C:/code/alpha）"
    );
    expect(formatPromptModuleScopeLabel("project", "proj-missing", resolveProject, zh)).toBe(
      "项目：未知或已移除项目 proj-missing"
    );
  });

  it("草稿目标与字段变化由稳定枚举重组，中英文文案分离", () => {
    expectEnglish(formatDraftTargetLabel({ kind: "existing_module" }, "Rule A", "Rule B", en));
    expectEnglish(formatDraftTargetLabel({ kind: "new_module" }, "", "Rule B", en));
    expect(formatDraftTargetLabel({ kind: "existing_module" }, "规则甲", "规则乙", zh)).toBe(
      "修改模块「规则甲」"
    );

    expectEnglish(formatDraftFieldChangeLabel("enabled", en));
    expectEnglish(formatDraftFieldValue("enabled", "启用", en));
    expectEnglish(formatDraftFieldValue("maxChars", "（不限/空）", en));
    expect(formatDraftFieldValue("enabled", "启用", zh)).toBe("启用");
    expect(formatDraftFieldValue("enabled", "停用", zh)).toBe("停用");
    expect(formatDraftFieldValue("maxChars", "（不限/空）", zh)).toBe("（不限/空）");
    // 用户数据按原样保留，不做翻译。
    expect(formatDraftFieldValue("title", "规则甲", en)).toBe("规则甲");

    expectEnglish(
      formatDraftScopeDescription("project", "proj-1", resolveProject, en)
    );
    expect(formatDraftScopeDescription("projects", null, resolveProject, zh)).toBe(
      "全部已登记项目"
    );
  });

  it("基线冲突原因逐条按生成器原文精确映射，多条并存互不串扰，英文无中文残留", () => {
    const zhReasons = [
      "目标模块版本已从草稿基线 3 变为当前 5（正文或配置在草稿创建后被修改）",
      "目标模块作用范围已发生变化，不再属于草稿原绑定范围",
      "目标作用范围内的其他模块或排序/启停配置发生并行变化，原差异基准环境已失效，需重新比较",
    ];
    // 版本变化与范围/指纹变化并存时，逐条映射各自保留原语义，不互相覆盖。
    const enMapped = zhReasons.map((r) => formatDraftConflictReason(r, en));
    for (const text of enMapped) expectEnglish(text);
    expect(enMapped[0]).toContain("3");
    expect(enMapped[0]).toContain("5");
    expect(new Set(enMapped).size).toBe(3);
    expect(formatDraftConflictReason(zhReasons[1], zh)).toBe(zhReasons[1]);
    expect(formatDraftConflictReason("目标规范模块已被删除，草稿绑定的对象不存在", zh)).toBe(
      "目标规范模块已被删除，草稿绑定的对象不存在"
    );
    // 未识别文案按原样兜底。
    expect(formatDraftConflictReason("未知的全新原因", en)).toBe("未知的全新原因");
  });

  it("草稿批准/重比对/拒绝失败码映射到对应语言，未知错误回退调用方兜底文案", () => {
    expectEnglish(formatDraftActionError("module_deleted", "", en));
    expectEnglish(formatDraftActionError("scope_changed", "", en));
    expectEnglish(formatDraftActionError("draft_stale", "", en));
    expect(formatDraftActionError("module_deleted", "", zh)).toContain("目标规范模块已被删除");
    expect(formatDraftActionError("scope_changed", "", zh)).toContain("作用范围已改变");
    // 未知错误码回退调用方给定的通用兜底文案（各操作各自措辞）。
    expect(formatDraftActionError("unknown_code", "发布失败", zh)).toBe("发布失败");
    expect(formatDraftActionError("unknown_code", "更新基线失败", zh)).toBe("更新基线失败");
  });

  it("来源健康告警与检查失败细节按状态重组，英文无中文残留", () => {
    const source = { selectedPath: "C:/notes/guide.md", approvedRealPath: "C:/notes/guide.md" };
    expectEnglish(formatSourceHealthWarning("blocked", source, source.approvedRealPath, en) ?? "");
    expectEnglish(formatSourceHealthWarning("missing", source, undefined, en) ?? "");
    expectEnglish(formatSourceHealthWarning("link_changed", source, "C:/other/evil.md", en) ?? "");
    expect(formatSourceHealthWarning("ok", source, source.approvedRealPath, zh)).toBeNull();

    expectEnglish(formatInspectionDetail("too_large", 600000, en));
    expectEnglish(formatInspectionDetail("not_file", undefined, en));
    expectEnglish(formatInspectionDetail("binary", undefined, en));
    expectEnglish(formatInspectionDetail("blocked", undefined, en));
    expectEnglish(formatInspectionDetail("unknown_future", undefined, en));

    expectEnglish(
      formatSectionIssuesSummary(
        [
          { selector: { path: [{ level: 1, title: "A" }] }, label: "A", kind: "missing", matchCount: 0 },
          { selector: { path: [{ level: 1, title: "B" }] }, label: "B", kind: "ambiguous", matchCount: 2 },
        ],
        en
      )
    );
    expect(
      formatSectionIssuesSummary(
        [{ selector: { path: [{ level: 1, title: "A" }] }, label: "A", kind: "missing", matchCount: 0 }],
        zh
      )
    ).toContain("1 个所选章节在源文件中已被删除或改名");
  });

  it("版本回滚失败码映射到对应语言，未知错误回退原始文本", () => {
    expectEnglish(formatRollbackError("module_deleted", "", en));
    expectEnglish(formatRollbackError("no_content_change", "", en));
    expectEnglish(formatRollbackError(undefined, "raw fallback", en));
    expect(formatRollbackError("version_corrupted", "", zh)).toContain("哈希校验不一致");
    expect(formatRollbackError(undefined, "原始回退", zh)).toBe("原始回退");
    expect(formatRollbackError(undefined, "", zh)).toBe("回滚失败");
  });
});

describe("上下文冲突定位纯映射支持目标语言", () => {
  const sections: ContextConflictSection[] = [
    {
      order: 1,
      label: "规则甲",
      nature: "human_rule",
      text: "请使用 Node.js 20.11.1。",
      mergedStartLine: 1,
    },
  ];

  it("版本不一致冲突按语言输出摘要与说明，判定行为一致", () => {
    const input = {
      sections,
      toolchainTools: [{ id: "node", label: "Node.js", status: "ok", version: "22.11.0" }],
      interpreter: null,
    } as Parameters<typeof findContextConflicts>[0];
    const zhConflicts = findContextConflicts(input);
    expect(zhConflicts.some((c) => c.kind === "version_mismatch")).toBe(true);
    const zhVersion = zhConflicts.find((c) => c.kind === "version_mismatch")!;
    expect(zhVersion.summary).toContain("人工规范写明版本");
    expect(zhVersion.systemFact).toContain("Node.js");

    const enConflicts = findContextConflicts(input, "en-US");
    const enVersion = enConflicts.find((c) => c.kind === "version_mismatch")!;
    expect(enVersion.kind).toBe(zhVersion.kind);
    expectEnglish(enVersion.summary);
    expectEnglish(enVersion.note);
    expectEnglish(enVersion.systemFact ?? "");
  });
});

describe("桌面上下文预览按当前语言生成展示文案", () => {
  it("previewContext 输出随 locale 切换；协议正文 mergedText 不含界面文案", async () => {
    const stateDir = makeTempDir();
    const hub = new HubService({
      port: 0,
      stateDir,
      configPath: path.join(stateDir, "config.json"),
      publicBaseUrl: null,
      defaultGlobalRoot: path.join(stateDir, "skills"),
      systemLocale: "zh-CN",
      prompter: new DenyPrompter(),
      log: () => undefined,
    });
    try {
      await hub.start();
      hub.updateConfig({ locale: "en-US" });
      expect(hub.getResolvedLocale()).toBe("en-US");

      const enPreview = hub.previewContext({ kind: "global" });
      expectEnglish(enPreview.target.label);
      expectEnglish(enPreview.usage.label);
      expectEnglish(enPreview.usage.note);
      expectEnglish(enPreview.observability.preview);
      expectEnglish(enPreview.observability.actualReturn);
      expectEnglish(enPreview.observability.modelAdoption);
      expectEnglish(enPreview.access.note);
      expectEnglish(enPreview.lastActualReturn.note);
      for (const section of enPreview.sections) {
        expectEnglish(section.label);
        expectEnglish(section.source);
      }
      // 冲突定位（含系统事实对照）经 finishPreview 按当前语言输出，不得残留中文。
      for (const conflict of enPreview.conflicts) {
        expectEnglish(conflict.summary);
        expectEnglish(conflict.note);
        if (conflict.systemFact) expectEnglish(conflict.systemFact);
      }
      // mergedText 只含规范正文与协议内容，不含界面提示文案。
      expect(enPreview.mergedText).not.toContain("预览：");
      expect(enPreview.mergedText).not.toContain("估算用量");

      hub.updateConfig({ locale: "zh-CN" });
      const zhPreview = hub.previewContext({ kind: "global" });
      expect(zhPreview.target.label).toBe("全局（不传参数）");
      expect(zhPreview.usage.label).toBe("估算用量（非精确计费）");
      expect(zhPreview.observability.modelAdoption).toContain("模型采用：未知");

      // 红线拦截目录的英文预览：原因与说明按 error.path.* 词典键本地化，无中文残留。
      hub.updateConfig({ locale: "en-US" });
      const blockedDir = path.join(stateDir, "blocked-preview");
      fs.mkdirSync(blockedDir, { recursive: true });
      hub.projectStore.setCustomRedlines([blockedDir]);
      const blockedEn = hub.previewContext({ kind: "directory", rootPath: blockedDir });
      expect(blockedEn.status).toBe("blocked");
      expect(blockedEn.access.state).toBe("blocked");
      expectEnglish(blockedEn.access.reason ?? "");
      expectEnglish(blockedEn.access.note);
      // 中文模式下同一拦截仍输出原文语义（既有 context-preview 测试断言的关键词保持兼容）。
      hub.updateConfig({ locale: "zh-CN" });
      const blockedZh = hub.previewContext({ kind: "directory", rootPath: blockedDir });
      expect(blockedZh.access.reason).toContain("自定义敏感屏蔽规则");
    } finally {
      await hub.close();
    }
  });
});

// 保证词典键引用在类型层面成立（TranslationKey 由 zhCN 推导，缺键会在类型检查报错）。
const KEY_SANITY: TranslationKey[] = [
  "prompts.tab.modules",
  "sourceImport.title",
  "sourceReview.picker.apply",
  "drafts.panel.title",
  "versionHistory.panel.title",
  "ctxView.desc",
  "ctxPreview.target.global",
];
void KEY_SANITY;
void translate;
