/**
 * Markdown 标题树解析与按标题路径选择章节（纯 TypeScript，无文件 IO）。
 * 跨版本定位依据为「祖先链 (level, title) 序列」：不使用行号，也不使用同名兄弟序号，
 * 因为插入同名兄弟会改变序号。同一祖先路径下出现多个同名同级标题即判为歧义。
 */

export interface SectionSelectorItem {
  level: number;
  title: string;
}

export interface SectionSelector {
  path: SectionSelectorItem[];
}

export interface MarkdownSectionInfo {
  /** 内容快照内标识（选择器路径序列化 + 同名序号仅用于界面 key 去重，不参与选择器匹配）。 */
  key: string;
  selector: SectionSelector;
  level: number;
  title: string;
  rawHeading: string;
  /** 1-based 起始行（含标题行本身）。 */
  startLine: number;
  /** 1-based 结束行（含，覆盖子章节直到下一个同级或更高级标题之前）。 */
  endLine: number;
  lineCount: number;
  charCount: number;
  descendantCount: number;
  /** 同 selector 在当前文档中匹配数 > 1 时为 true。 */
  ambiguous: boolean;
}

export interface SectionSelectionIssue {
  selector: SectionSelector;
  label: string;
  kind: "missing" | "ambiguous" | "overlap" | "invalid";
  matchCount: number;
}

export type SectionExtractionResult =
  | {
      ok: true;
      text: string;
      sections: Array<{
        selector: SectionSelector;
        title: string;
        level: number;
        startLine: number;
        endLine: number;
      }>;
    }
  | {
      ok: false;
      status: "missing" | "ambiguous" | "overlap" | "invalid";
      issues: SectionSelectionIssue[];
      reason: string;
    };

const MAX_SELECTOR_DEPTH = 32;
const MAX_SELECTOR_TITLE_CHARS = 500;

function normalizeLines(text: string): string[] {
  const norm = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = norm.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

interface RawHeadingLine {
  lineIndex: number; // 0-based
  level: number;
  title: string;
  raw: string;
}

interface FenceState {
  char: "`" | "~";
  length: number;
}

function parseFenceLine(line: string): { char: "`" | "~"; length: number; rest: string } | null {
  const m = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
  if (!m) return null;
  const run = m[1];
  const rest = m[2] ?? "";
  return { char: run[0] as "`" | "~", length: run.length, rest };
}

export function serializeSelectorKey(selector: SectionSelector): string {
  return JSON.stringify(selector.path.map((seg) => [seg.level, seg.title]));
}

export function selectorsEqual(a: SectionSelector, b: SectionSelector): boolean {
  return serializeSelectorKey(a) === serializeSelectorKey(b);
}

export function selectorToLabel(selector: SectionSelector): string {
  return selector.path.map((seg) => `${"#".repeat(seg.level)} ${seg.title}`).join(" › ");
}

export function validateSectionSelectorShape(selector: unknown): string | null {
  if (!selector || typeof selector !== "object" || Array.isArray(selector)) {
    return "章节选择器必须是对象";
  }
  const path = (selector as { path?: unknown }).path;
  if (!Array.isArray(path) || path.length === 0 || path.length > MAX_SELECTOR_DEPTH) {
    return `章节选择器路径长度必须在 1 到 ${MAX_SELECTOR_DEPTH} 之间`;
  }
  for (const seg of path) {
    if (!seg || typeof seg !== "object" || Array.isArray(seg)) return "章节路径段格式无效";
    const s = seg as { level?: unknown; title?: unknown };
    if (typeof s.level !== "number" || !Number.isInteger(s.level) || s.level < 1 || s.level > 6) {
      return "标题层级必须是 1 到 6 的整数";
    }
    if (
      typeof s.title !== "string" ||
      !s.title.trim() ||
      s.title !== s.title.trim() ||
      [...s.title].length > MAX_SELECTOR_TITLE_CHARS
    ) {
      return "标题文本必须是非空且首尾无空白字符的字符串（不超过 500 字符）";
    }
    if (s.title.includes("\n") || s.title.includes("\r")) return "标题文本不能包含换行";
  }
  return null;
}

/** 严格校验一组选择器：非空、逐项合法、去重精确重复、拒绝父子或祖先重叠。 */
export function validateSectionSelectors(selectors: unknown): SectionSelector[] {
  if (!Array.isArray(selectors) || selectors.length === 0) {
    throw new Error("至少选择一个要复用的规范章节");
  }
  if (selectors.length > 200) {
    throw new Error("单次最多选择 200 个章节");
  }
  const normalized: SectionSelector[] = [];
  for (const item of selectors) {
    const err = validateSectionSelectorShape(item);
    if (err) throw new Error(err);
    const sel = item as SectionSelector;
    const copy: SectionSelector = { path: sel.path.map((s) => ({ level: s.level, title: s.title })) };
    if (!normalized.some((existing) => selectorsEqual(existing, copy))) {
      normalized.push(copy);
    }
  }
  for (let i = 0; i < normalized.length; i++) {
    for (let j = i + 1; j < normalized.length; j++) {
      if (isSelectorAncestorOf(normalized[i], normalized[j]) || isSelectorAncestorOf(normalized[j], normalized[i])) {
        throw new Error(
          `所选章节存在父子重叠（${selectorToLabel(normalized[i])} 与 ${selectorToLabel(normalized[j])}），父章节已包含子章节，请只选其一`
        );
      }
    }
  }
  return normalized;
}

function isSelectorAncestorOf(a: SectionSelector, b: SectionSelector): boolean {
  if (a.path.length >= b.path.length) return false;
  return a.path.every((seg, i) => b.path[i].level === seg.level && b.path[i].title === seg.title);
}

/** 解析 ATX 与 Setext 标题树；忽略围栏代码块和缩进代码块内的伪标题。 */
export function parseMarkdownSections(markdown: string): MarkdownSectionInfo[] {
  const lines = normalizeLines(markdown);
  const rawHeadings: RawHeadingLine[] = [];
  let fence: FenceState | null = null;
  let prevSetextConsumedIndex = -1;
  let lastHeadingLineIndex = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      const f = parseFenceLine(line);
      if (f && f.char === fence.char && f.length >= fence.length && /^[ \t]*$/.test(f.rest)) {
        fence = null;
      }
      continue;
    }
    const f = parseFenceLine(line);
    if (f && !(f.char === "`" && f.rest.includes("`"))) {
      fence = { char: f.char, length: f.length };
      continue;
    }

    const atx = line.match(/^ {0,3}(#{1,6})(?:[ \t]+(.*)|[ \t]*)$/);
    if (atx) {
      const hashes = atx[1];
      let title = (atx[2] ?? "").replace(/[ \t]+#+[ \t]*$/, "").trim();
      // 空标题（如单独一行 "###"）标题名为空字符串时仍保留可解析，但选择器校验会要求非空。
      rawHeadings.push({ lineIndex: i, level: hashes.length, title, raw: line });
      lastHeadingLineIndex = i;
      prevSetextConsumedIndex = i;
      continue;
    }

    // Setext：非空普通段落行紧跟 = 或 - 下划线；该行不能是刚解析出的标题或刚被消费的行。
    const setext = line.match(/^ {0,3}(=+|-+)[ \t]*$/);
    if (setext && i > 0 && i - 1 > prevSetextConsumedIndex && i - 1 > lastHeadingLineIndex) {
      const prev = lines[i - 1];
      if (prev.trim() && !/^ {0,3}#/.test(prev) && !parseFenceLine(prev) && !/^ {4,}/.test(prev)) {
        // 去掉已经压入的普通行：上一行若尚未作为标题，移除其作为普通正文的身份（这里只收集标题，不需要移除）。
        const level = setext[1][0] === "=" ? 1 : 2;
        rawHeadings.push({
          lineIndex: i - 1,
          level,
          title: prev.trim(),
          raw: prev,
        });
        prevSetextConsumedIndex = i;
        lastHeadingLineIndex = i;
        continue;
      }
    }
  }

  // Setext 标题的结束行由后续标题界定，起始行使用段落行（rawHeadings 已按行号递增，Setext 紧跟上一行不会与后续标题乱序）。
  rawHeadings.sort((a, b) => a.lineIndex - b.lineIndex);

  interface Frame {
    level: number;
    title: string;
    selector: SectionSelector;
    startLine: number;
    endLine: number;
    headingLineIndex: number;
  }
  const stack: Frame[] = [];
  const frames: Frame[] = [];
  for (const h of rawHeadings) {
    while (stack.length > 0 && stack[stack.length - 1].level >= h.level) {
      const closed = stack.pop()!;
      closed.endLine = h.lineIndex; // 0-based index 恰为前一行的 1-based 行号
    }
    const selector: SectionSelector = {
      path: [
        ...stack.map((f) => ({ level: f.level, title: f.title })),
        { level: h.level, title: h.title },
      ],
    };
    const frame: Frame = {
      level: h.level,
      title: h.title,
      selector,
      startLine: h.lineIndex + 1,
      endLine: lines.length,
      headingLineIndex: h.lineIndex,
    };
    stack.push(frame);
    frames.push(frame);
  }

  const counts = new Map<string, number>();
  for (const frame of frames) {
    const key = serializeSelectorKey(frame.selector);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  // descendantCount：startLine..endLine 内嵌套的其他标题数。
  const infoList: MarkdownSectionInfo[] = frames.map((frame, index) => {
    let descendantCount = 0;
    for (let j = index + 1; j < frames.length; j++) {
      const other = frames[j];
      if (other.startLine > frame.endLine) break;
      descendantCount++;
    }
    const textSlice = lines.slice(frame.startLine - 1, frame.endLine).join("\n");
    const key = serializeSelectorKey(frame.selector);
    const matchCount = counts.get(key) ?? 0;
    return {
      key: `${key}#${frame.startLine}`,
      selector: frame.selector,
      level: frame.level,
      title: frame.title,
      rawHeading: lines[frame.headingLineIndex] ?? "",
      startLine: frame.startLine,
      endLine: frame.endLine,
      lineCount: Math.max(1, frame.endLine - frame.startLine + 1),
      charCount: textSlice.length,
      descendantCount,
      ambiguous: matchCount > 1,
    };
  });
  return infoList;
}

/** 按选择器提取章节正文（每个选中章节包含其下属子章节，按传入选择器顺序拼接）。 */
export function extractSectionsBySelectors(
  markdown: string,
  selectors: readonly SectionSelector[]
): SectionExtractionResult {
  let normalizedSelectors: SectionSelector[];
  try {
    normalizedSelectors = validateSectionSelectors(selectors);
  } catch (err) {
    const reason = (err as Error).message;
    return {
      ok: false,
      status: reason.includes("重叠") ? "overlap" : "invalid",
      issues: [],
      reason,
    };
  }

  const nodes = parseMarkdownSections(markdown);
  const lines = normalizeLines(markdown);
  const byKey = new Map<string, MarkdownSectionInfo[]>();
  for (const node of nodes) {
    const key = serializeSelectorKey(node.selector);
    const list = byKey.get(key) ?? [];
    list.push(node);
    byKey.set(key, list);
  }

  const issues: SectionSelectionIssue[] = [];
  const matched: MarkdownSectionInfo[] = [];
  for (const selector of normalizedSelectors) {
    const found = byKey.get(serializeSelectorKey(selector)) ?? [];
    if (found.length === 0) {
      issues.push({
        selector,
        label: selectorToLabel(selector),
        kind: "missing",
        matchCount: 0,
      });
    } else if (found.length > 1) {
      issues.push({
        selector,
        label: selectorToLabel(selector),
        kind: "ambiguous",
        matchCount: found.length,
      });
    } else {
      matched.push(found[0]);
    }
  }

  if (issues.length > 0) {
    const missingCount = issues.filter((i) => i.kind === "missing").length;
    const ambCount = issues.filter((i) => i.kind === "ambiguous").length;
    const status = ambCount > 0 ? "ambiguous" : "missing";
    const parts: string[] = [];
    if (missingCount > 0) parts.push(`${missingCount} 个所选章节在源文件中已被删除或改名`);
    if (ambCount > 0) parts.push(`${ambCount} 个所选章节匹配到多个同名标题（歧义）`);
    return {
      ok: false,
      status,
      issues,
      reason: `${parts.join("，")}：请重新选择章节，系统不会自动扩大到全文。`,
    };
  }

  const chunks = matched.map((node) => ({
    selector: node.selector,
    title: node.title,
    level: node.level,
    startLine: node.startLine,
    endLine: node.endLine,
    text: lines.slice(node.startLine - 1, node.endLine).join("\n").trimEnd(),
  }));
  return {
    ok: true,
    text: chunks.map((c) => c.text).join("\n\n"),
    sections: chunks.map(({ text: _text, ...meta }) => meta),
  };
}
