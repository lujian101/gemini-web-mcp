import { translate, type ResolvedLocale, type TranslationKey } from "./i18n.js";
import type { ContextSectionNature } from "./context-assembly.js";
import type { ToolchainToolId } from "./toolchain.js";

export interface ContextConflictSection {
  order: number;
  label: string;
  nature: ContextSectionNature;
  moduleId?: string;
  text: string;
  mergedStartLine: number;
}

export interface ContextConflictLocation {
  sectionOrder: number;
  sectionLabel: string;
  nature: ContextSectionNature;
  moduleId?: string;
  line: number;
  mergedLine: number;
  snippet: string;
}

export interface ContextConflictItem {
  kind: "version_mismatch" | "directive_polarity";
  summary: string;
  locations: ContextConflictLocation[];
  systemFact?: string;
  note: string;
}

export interface ContextConflictInputs {
  sections: readonly ContextConflictSection[];
  toolchainTools: ReadonlyArray<{
    id: ToolchainToolId;
    label: string;
    status: string;
    version: string | null;
  }>;
  /** Only provided when the interpreter field is enabled and sent in context. */
  interpreter?: { program: string; status: string; version: string | null } | null;
}

const MAX_CONFLICTS = 50;
const MAX_LOCATIONS_PER_CONFLICT = 4;

function majorMinor(version: string): string | null {
  const match = version.match(/(\d+)\.(\d+)/);
  return match ? `${Number(match[1])}.${Number(match[2])}` : null;
}

const VERSION_BRIDGE = String.raw`(?:\s*(?:版本|version))?(?:\s*固定使用|\s*固定为|\s*指定为|\s*采用)?\s*[:：=为是]?\s*v?`;

function toolVersionPattern(id: ToolchainToolId): RegExp {
  switch (id) {
    case "git":
      return new RegExp(String.raw`\bgit${VERSION_BRIDGE}(\d+\.\d+(?:\.\d+)?)\b`, "gi");
    case "python":
      return new RegExp(String.raw`\bpython3?${VERSION_BRIDGE}(\d+\.\d+(?:\.\d+)?)\b`, "gi");
    case "node":
      return new RegExp(String.raw`\bnode(?:\.js)?${VERSION_BRIDGE}(\d+\.\d+(?:\.\d+)?)\b`, "gi");
    case "pnpm":
      return new RegExp(String.raw`\bpnpm${VERSION_BRIDGE}(\d+\.\d+(?:\.\d+)?)\b`, "gi");
    case "uv":
      return new RegExp(String.raw`\buv${VERSION_BRIDGE}(\d+\.\d+(?:\.\d+)?)\b`, "gi");
  }
}

function isPowerShellProgram(program: string): boolean {
  return /powershell|pwsh/i.test(program);
}

const NEGATION_PATTERN = /(严禁|禁止|不得|不要|不可|不能|切勿)/;
const POSITIVE_PATTERN = /(必须|务必|应当|应该|确保)/;
const MODAL_STRIP_PATTERN = /(请|务必|必须|应当|应该|需要|确保|一定|严禁|禁止|不得|不要|不可|不能|切勿)/g;

function directiveCoreAndPolarity(line: string): { core: string; polarity: "positive" | "negative" } | null {
  const trimmed = line.trim();
  if (trimmed.length < 8 || trimmed.length > 240) return null;
  if (/^(#|>|\||`|- \[)/.test(trimmed)) return null;
  const neg = NEGATION_PATTERN.test(trimmed);
  const pos = POSITIVE_PATTERN.test(trimmed);
  if (neg === pos) return null; // 中性或同句双重极性不判定
  const core = trimmed
    .replace(/^\s*(?:[-*+]|\d+[.)、])\s*/, "")
    .replace(MODAL_STRIP_PATTERN, "")
    .replace(/[\s。；;，,：:]/g, "")
    .toLowerCase();
  if (core.length < 6) return null;
  return { core, polarity: neg ? "negative" : "positive" };
}

function toLocation(
  section: ContextConflictSection,
  lineIndex: number,
  line: string
): ContextConflictLocation {
  const trimmed = line.trim();
  return {
    sectionOrder: section.order,
    sectionLabel: section.label,
    nature: section.nature,
    ...(section.moduleId ? { moduleId: section.moduleId } : {}),
    line: lineIndex + 1,
    mergedLine: section.mergedStartLine + lineIndex,
    snippet: trimmed.length > 160 ? `${trimmed.slice(0, 160)}…` : trimmed,
  };
}

/**
 * 确定性规则匹配的潜在冲突定位（不做语义模型推断）：
 * 1. 人工规范中写明的工具或解释器版本与本机实际探测并发送的版本不一致；
 * 2. 不同人工规范章节中出现核心表述相同但正负极性相反的指令行。
 *
 * 展示文案支持传入目标语言（缺省 zh-CN 兼容既有调用方）；匹配逻辑与语言无关。
 */
export function findContextConflicts(
  input: ContextConflictInputs,
  locale: ResolvedLocale = "zh-CN"
): ContextConflictItem[] {
  const t = (key: TranslationKey, vars?: Record<string, string | number>) =>
    translate(locale, key, vars);
  const conflicts: ContextConflictItem[] = [];
  const humanSections = input.sections.filter((s) => s.nature === "human_rule");

  const versionChecks: Array<{
    pattern: RegExp;
    expectedMajorMinor: string;
    factLabel: string;
  }> = [];
  for (const tool of input.toolchainTools) {
    if (tool.status !== "ok" || !tool.version) continue;
    const mm = majorMinor(tool.version);
    if (!mm) continue;
    versionChecks.push({
      pattern: toolVersionPattern(tool.id),
      expectedMajorMinor: mm,
      factLabel: t("ctxPreview.conflict.factTool", { label: tool.label, version: tool.version }),
    });
  }
  if (
    input.interpreter &&
    input.interpreter.status === "ok" &&
    input.interpreter.version &&
    isPowerShellProgram(input.interpreter.program)
  ) {
    const mm = majorMinor(input.interpreter.version);
    if (mm) {
      versionChecks.push({
        pattern: new RegExp(String.raw`powershell${VERSION_BRIDGE}(\d+\.\d+(?:\.\d+)?)\b`, "gi"),
        expectedMajorMinor: mm,
        factLabel: t("ctxPreview.conflict.factInterpreter", {
          program: input.interpreter.program,
          version: input.interpreter.version,
        }),
      });
    }
  }

  const seenVersionLines = new Set<string>();
  if (versionChecks.length > 0) {
    for (const section of humanSections) {
      const lines = section.text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (/^\s*#/.test(line)) continue;
        for (const check of versionChecks) {
          check.pattern.lastIndex = 0;
          let match: RegExpExecArray | null;
          while ((match = check.pattern.exec(line)) !== null) {
            const found = majorMinor(match[1]);
            if (!found || found === check.expectedMajorMinor) continue;
            const key = `${section.order}:${i}:${check.expectedMajorMinor}:${match[1]}`;
            if (seenVersionLines.has(key)) continue;
            seenVersionLines.add(key);
            conflicts.push({
              kind: "version_mismatch",
              summary: t("ctxPreview.conflict.versionMismatchSummary", {
                version: match[1],
                fact: check.factLabel,
              }),
              locations: [toLocation(section, i, line)],
              systemFact: check.factLabel,
              note: t("ctxPreview.conflict.versionMismatchNote"),
            });
            if (conflicts.length >= MAX_CONFLICTS) return conflicts;
            break;
          }
        }
      }
    }
  }

  const byCore = new Map<string, Array<{ polarity: "positive" | "negative"; location: ContextConflictLocation; sectionKey: string }>>();
  for (const section of humanSections) {
    const sectionKey = section.moduleId ?? `section:${section.order}`;
    const lines = section.text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const parsed = directiveCoreAndPolarity(lines[i]);
      if (!parsed) continue;
      const entry = { polarity: parsed.polarity, location: toLocation(section, i, lines[i]), sectionKey };
      const list = byCore.get(parsed.core) ?? [];
      list.push(entry);
      byCore.set(parsed.core, list);
    }
  }

  for (const entries of byCore.values()) {
    const positives = entries.filter((e) => e.polarity === "positive");
    const negatives = entries.filter((e) => e.polarity === "negative");
    if (positives.length === 0 || negatives.length === 0) continue;
    const hasDistinctPair = positives.some((p) =>
      negatives.some(
        (n) => p.sectionKey !== n.sectionKey || p.location.line !== n.location.line
      )
    );
    if (!hasDistinctPair) continue;
    const locations: ContextConflictLocation[] = [];
    const seenLoc = new Set<string>();
    for (const entry of [...positives, ...negatives]) {
      const key = `${entry.location.sectionOrder}:${entry.location.line}:${entry.location.snippet}`;
      if (seenLoc.has(key)) continue;
      seenLoc.add(key);
      locations.push(entry.location);
      if (locations.length >= MAX_LOCATIONS_PER_CONFLICT) break;
    }
    if (locations.length < 2) continue;
    conflicts.push({
      kind: "directive_polarity",
      summary: t("ctxPreview.conflict.polaritySummary", { snippet: locations[0].snippet }),
      locations,
      note: t("ctxPreview.conflict.polarityNote"),
    });
    if (conflicts.length >= MAX_CONFLICTS) break;
  }

  return conflicts;
}
