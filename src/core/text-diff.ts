export type DiffLineType = "context" | "add" | "del" | "skip";

export interface DiffLine {
  type: DiffLineType;
  text: string;
  oldLine?: number;
  newLine?: number;
}

export interface TextDiffSummary {
  added: number;
  removed: number;
  unchanged: number;
}

export interface TextDiffResult {
  lines: DiffLine[];
  summary: TextDiffSummary;
  /** True when the LCS matrix budget was exceeded and large middle blocks fell back to del+add. */
  fallbackBlocks: boolean;
}

const MAX_LCS_CELLS = 1_000_000;
const DEFAULT_CONTEXT_LINES = 3;

function splitNormalizedLines(text: string): string[] {
  if (!text) return [];
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
}

/**
 * Bounded line diff: trims common prefix/suffix first, then runs LCS DP on the middle
 * region when within the matrix budget and falls back to whole-block del+add otherwise.
 * Unchanged runs longer than 2*contextLines+1 are collapsed into a `skip` row.
 */
export function diffLines(
  oldText: string,
  newText: string,
  options: { contextLines?: number | null } = {}
): TextDiffResult {
  const contextLines =
    options.contextLines === undefined
      ? DEFAULT_CONTEXT_LINES
      : options.contextLines === null
        ? Number.POSITIVE_INFINITY
        : Math.max(0, Math.floor(options.contextLines));

  const a = splitNormalizedLines(oldText);
  const b = splitNormalizedLines(newText);

  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);

  interface Tagged {
    type: "context" | "add" | "del";
    text: string;
    oldLine?: number;
    newLine?: number;
  }
  const tagged: Tagged[] = [];
  for (let i = 0; i < prefix; i++) {
    tagged.push({ type: "context", text: a[i], oldLine: i + 1, newLine: i + 1 });
  }

  const n = midA.length;
  const m = midB.length;
  let fallbackBlocks = false;
  if (n === 0 && m === 0) {
    // nothing in middle
  } else if (n === 0 || m === 0 || n * m > MAX_LCS_CELLS) {
    fallbackBlocks = n > 0 && m > 0 && n * m > MAX_LCS_CELLS;
    for (let i = 0; i < n; i++) {
      tagged.push({ type: "del", text: midA[i], oldLine: prefix + i + 1 });
    }
    for (let j = 0; j < m; j++) {
      tagged.push({ type: "add", text: midB[j], newLine: prefix + j + 1 });
    }
  } else {
    const width = m + 1;
    const table = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        const cell = i * width + j;
        if (midA[i] === midB[j]) {
          table[cell] = table[(i + 1) * width + (j + 1)] + 1;
        } else {
          table[cell] = Math.max(table[(i + 1) * width + j], table[i * width + (j + 1)]);
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && midA[i] === midB[j]) {
        tagged.push({
          type: "context",
          text: midA[i],
          oldLine: prefix + i + 1,
          newLine: prefix + j + 1,
        });
        i++;
        j++;
      } else if (i < n && (j === m || table[(i + 1) * width + j] >= table[i * width + (j + 1)])) {
        tagged.push({ type: "del", text: midA[i], oldLine: prefix + i + 1 });
        i++;
      } else {
        tagged.push({ type: "add", text: midB[j], newLine: prefix + j + 1 });
        j++;
      }
    }
  }

  for (let k = 0; k < suffix; k++) {
    tagged.push({
      type: "context",
      text: a[a.length - suffix + k],
      oldLine: a.length - suffix + k + 1,
      newLine: b.length - suffix + k + 1,
    });
  }

  let added = 0;
  let removed = 0;
  let unchanged = 0;
  for (const t of tagged) {
    if (t.type === "add") added++;
    else if (t.type === "del") removed++;
    else unchanged++;
  }

  const lines: DiffLine[] = [];
  if (!Number.isFinite(contextLines)) {
    for (const t of tagged) {
      lines.push({ type: t.type, text: t.text, oldLine: t.oldLine, newLine: t.newLine });
    }
    return { lines, summary: { added, removed, unchanged }, fallbackBlocks };
  }

  const keep = new Uint8Array(tagged.length);
  for (let i = 0; i < tagged.length; i++) {
    if (tagged[i].type !== "context") {
      const start = Math.max(0, i - contextLines);
      const end = Math.min(tagged.length - 1, i + contextLines);
      for (let k = start; k <= end; k++) {
        if (tagged[k].type === "context") keep[k] = 1;
      }
    }
  }

  let skipCount = 0;
  let skippedOldStart: number | undefined;
  let skippedNewStart: number | undefined;
  const flushSkip = () => {
    if (skipCount <= 0) return;
    lines.push({
      type: "skip",
      text: `…（省略 ${skipCount} 行未变化内容）`,
      ...(skippedOldStart !== undefined ? { oldLine: skippedOldStart } : {}),
      ...(skippedNewStart !== undefined ? { newLine: skippedNewStart } : {}),
    });
    skipCount = 0;
    skippedOldStart = undefined;
    skippedNewStart = undefined;
  };

  for (let i = 0; i < tagged.length; i++) {
    const t = tagged[i];
    if (t.type === "context" && !keep[i]) {
      if (skipCount === 0) {
        skippedOldStart = t.oldLine;
        skippedNewStart = t.newLine;
      }
      skipCount++;
      continue;
    }
    flushSkip();
    lines.push({
      type: t.type,
      text: t.text,
      ...(t.oldLine !== undefined ? { oldLine: t.oldLine } : {}),
      ...(t.newLine !== undefined ? { newLine: t.newLine } : {}),
    });
  }
  flushSkip();

  return { lines, summary: { added, removed, unchanged }, fallbackBlocks };
}
