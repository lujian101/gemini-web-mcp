import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

const PUBLIC_DOCS = [
  "README.md",
  "README.zh-CN.md",
  "CONTRIBUTING.md",
  "SECURITY.md",
  "CHANGELOG.md",
  "GLOSSARY.md",
  "docs/architecture.md",
  "docs/architecture.en.md",
  "docs/setup-guide.md",
  "docs/setup-guide.en.md",
  "docs/skills-and-mcp-bridge-guide.md",
  "docs/skills-and-mcp-bridge-guide.en.md",
];

function collectAdrDocs(): string[] {
  const adrDir = path.join(REPO_ROOT, "docs", "adr");
  if (!fs.existsSync(adrDir)) return [];
  return fs
    .readdirSync(adrDir)
    .filter((f) => f.endsWith(".md"))
    .map((f) => `docs/adr/${f}`);
}

function stripFencedCodeBlocks(md: string): string {
  return md.replace(/```[\s\S]*?```/g, "");
}

function extractLocalTargets(md: string): string[] {
  const cleaned = stripFencedCodeBlocks(md);
  const targets: string[] = [];

  // Markdown links & images: [label](target) or ![alt](target)
  const mdLinkRe = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  for (const m of cleaned.matchAll(mdLinkRe)) {
    targets.push(m[1]);
  }

  // HTML <img src="..."> and <a href="...">
  const htmlAttrRe = /<(?:img|a)\b[^>]*\b(?:src|href)="([^"]+)"/gi;
  for (const m of cleaned.matchAll(htmlAttrRe)) {
    targets.push(m[1]);
  }

  return targets.filter(
    (t) =>
      !t.startsWith("http://") &&
      !t.startsWith("https://") &&
      !t.startsWith("mailto:") &&
      !t.startsWith("#")
  );
}

describe("public bilingual documentation integrity", () => {
  it("keeps all relative links and image paths valid without private governance targets", () => {
    const allDocs = [...PUBLIC_DOCS, ...collectAdrDocs()];
    const broken: string[] = [];
    const privateRefs: string[] = [];

    for (const relDoc of allDocs) {
      const fullDoc = path.join(REPO_ROOT, relDoc);
      expect(fs.existsSync(fullDoc), `Missing expected doc: ${relDoc}`).toBe(true);
      const content = fs.readFileSync(fullDoc, "utf8");

      // Check raw content for Obsidian-style private wiki links
      if (/\[\[\.agentic-dev\/|\[\[\.scratch\//.test(content)) {
        privateRefs.push(`${relDoc}: contains private wiki link`);
      }

      for (const rawTarget of extractLocalTargets(content)) {
        const withoutAnchor = rawTarget.split("#")[0].split("?")[0];
        if (!withoutAnchor) continue;
        if (
          withoutAnchor.includes(".agentic-dev") ||
          withoutAnchor.includes(".scratch") ||
          withoutAnchor.includes(".agents-ruler") ||
          withoutAnchor.includes("_archive")
        ) {
          privateRefs.push(`${relDoc} -> ${rawTarget}`);
          continue;
        }
        const resolved = path.resolve(path.dirname(fullDoc), withoutAnchor);
        if (!fs.existsSync(resolved)) {
          broken.push(`${relDoc} -> ${rawTarget}`);
        }
      }
    }

    expect(privateRefs, "Public docs must not link to local private governance directories").toEqual([]);
    expect(broken, "All relative doc links and embedded screenshots must exist").toEqual([]);
  });

  it("ensures English README has zero residual Chinese UI terms and embeds sanitized English screenshots", () => {
    const readme = fs.readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");
    const withoutLangSwitch = readme.replace("[简体中文](README.zh-CN.md)", "");
    const cjkMatches = withoutLangSwitch.match(/[\u3400-\u9fff]+/g) ?? [];
    expect(cjkMatches, "README.md must not contain residual Chinese text").toEqual([]);

    expect(readme).toContain("docs/images/dashboard-en.png");
    expect(readme).toContain("docs/images/skills-en.png");
    expect(readme).toContain("docs/images/mcp-bridge-en.png");
    expect(readme).toContain("docs/images/approval-popup-en.png");
    expect(readme).toContain("docs/images/communication-guide-en.png");
    expect(readme).toContain("docs/architecture.en.md");
    expect(readme).toContain("docs/setup-guide.en.md");
    expect(readme).toContain("docs/skills-and-mcp-bridge-guide.en.md");
  });

  it("ensures Chinese README embeds sanitized Chinese screenshots and links to Chinese guides", () => {
    const readmeZh = fs.readFileSync(path.join(REPO_ROOT, "README.zh-CN.md"), "utf8");
    expect(readmeZh).toContain("docs/images/dashboard-zh.png");
    expect(readmeZh).toContain("docs/images/skills-zh.png");
    expect(readmeZh).toContain("docs/images/mcp-bridge-zh.png");
    expect(readmeZh).toContain("docs/images/approval-popup-zh.png");
    expect(readmeZh).toContain("docs/images/communication-guide-zh.png");
    expect(readmeZh).toContain("docs/architecture.md");
    expect(readmeZh).toContain("docs/setup-guide.md");
    expect(readmeZh).toContain("docs/skills-and-mcp-bridge-guide.md");
  });

  it("keeps CONTRIBUTING.md free of maintainer-private governance tooling requirements", () => {
    const contributing = fs.readFileSync(path.join(REPO_ROOT, "CONTRIBUTING.md"), "utf8");
    expect(contributing).not.toMatch(/\.agentic-dev|\.agents-ruler|ruler\.bat|wiki_governance|wiki_lint/);
    expect(contributing).toContain("pnpm check:oss");
    expect(contributing).toContain("pnpm typecheck");
    expect(contributing).toContain("pnpm test");
    expect(contributing).toContain("pnpm build");
  });
});
