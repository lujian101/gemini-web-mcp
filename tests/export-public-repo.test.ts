import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

interface ExportResult {
  ok: boolean;
  sourceDir: string;
  outDir: string;
  version: string;
  copiedFileCount: number;
  excludedCount: number;
  excludedEntries: string[];
  ossCheck: { ok: boolean; scannedFiles: number; violations: unknown[] } | null;
  git: {
    branch: string;
    commitSha: string;
    commitCount: number;
    authorName: string;
    authorEmail: string;
  } | null;
}

interface ExportModule {
  DEFAULT_PUBLIC_AUTHOR_NAME: string;
  DEFAULT_PUBLIC_AUTHOR_EMAIL: string;
  exportPublicRepo: (options: {
    sourceDir?: string;
    outDir: string;
    force?: boolean;
    initGit?: boolean;
    verify?: boolean;
    authorName?: string;
    authorEmail?: string;
    commitMessage?: string;
  }) => ExportResult;
  formatReleaseChecklist: (result: ExportResult) => string;
}

async function loadExporter(): Promise<ExportModule> {
  return (await import("../scripts/export-public-repo.mjs")) as ExportModule;
}

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("export-public-repo script", () => {
  it("strips private governance dirs, backups, and state files while creating a single clean commit", async () => {
    const { exportPublicRepo, formatReleaseChecklist, DEFAULT_PUBLIC_AUTHOR_NAME, DEFAULT_PUBLIC_AUTHOR_EMAIL } =
      await loadExporter();

    const outDir = path.join(makeTempDir("gwm-public-export-"), "public-repo");
    const hadAgenticDevBefore = fs.existsSync(path.join(REPO_ROOT, ".agentic-dev"));
    const hadScratchBefore = fs.existsSync(path.join(REPO_ROOT, ".scratch"));

    const result = exportPublicRepo({
      sourceDir: REPO_ROOT,
      outDir,
      initGit: true,
      verify: true,
    });

    expect(result.ok).toBe(true);
    expect(result.ossCheck?.ok).toBe(true);
    expect(result.ossCheck?.violations).toEqual([]);
    expect(result.copiedFileCount).toBeGreaterThan(50);

    // Excluded private directories and local-only governance files must not exist
    for (const excluded of [
      ".agentic-dev",
      ".agents-ruler",
      ".agents",
      "_archive",
      ".scratch",
      ".claude",
      ".codex",
      ".cursor",
      ".gemini",
      "AGENTS.md",
      "CLAUDE.md",
      "docs/agents",
      "node_modules",
      "dist",
      "dist-renderer",
      "release",
      "config.json",
      "auth-state.json",
      "hub-state.json",
    ]) {
      expect(fs.existsSync(path.join(outDir, excluded)), `${excluded} must be excluded`).toBe(false);
    }

    // Essential public files and screenshots must exist
    for (const required of [
      "package.json",
      "pnpm-lock.yaml",
      "README.md",
      "README.zh-CN.md",
      "CONTRIBUTING.md",
      "SECURITY.md",
      "LICENSE",
      "docs/architecture.en.md",
      "docs/setup-guide.en.md",
      "docs/skills-and-mcp-bridge-guide.en.md",
      "docs/images/dashboard-en.png",
      "docs/images/approval-popup-en.png",
      "docs/images/communication-guide-en.png",
      ".github/workflows/ci.yml",
      ".github/workflows/release-windows.yml",
      "scripts/check-oss-readiness.mjs",
      "scripts/export-public-repo.mjs",
    ]) {
      expect(fs.existsSync(path.join(outDir, required)), `${required} must exist in export`).toBe(true);
    }

    // Exported .gitignore should not reference private .agentic-dev/
    const exportedGitignore = fs.readFileSync(path.join(outDir, ".gitignore"), "utf8");
    expect(exportedGitignore).not.toContain(".agentic-dev/");

    // Clean git history must have exactly 1 commit with placeholder author/committer
    expect(result.git?.commitCount).toBe(1);
    const gitLog = execFileSync("git", ["log", "--all", "--format=%an|%ae|%cn|%ce"], {
      cwd: outDir,
      encoding: "utf8",
    }).trim();
    expect(gitLog).toBe(
      `${DEFAULT_PUBLIC_AUTHOR_NAME}|${DEFAULT_PUBLIC_AUTHOR_EMAIL}|${DEFAULT_PUBLIC_AUTHOR_NAME}|${DEFAULT_PUBLIC_AUTHOR_EMAIL}`
    );

    // Source repository must remain completely untouched
    expect(fs.existsSync(path.join(REPO_ROOT, ".agentic-dev"))).toBe(hadAgenticDevBefore);
    expect(fs.existsSync(path.join(REPO_ROOT, ".scratch"))).toBe(hadScratchBefore);

    const checklist = formatReleaseChecklist(result);
    expect(checklist).toContain("Public Release Checklist");
    expect(checklist).toContain(`git tag v${result.version}`);
    expect(checklist).toContain("SHA256SUMS.txt");
  }, 30_000);

  it("refuses exporting inside the source repository or overwriting non-empty targets without --force", async () => {
    const { exportPublicRepo } = await loadExporter();

    expect(() =>
      exportPublicRepo({
        sourceDir: REPO_ROOT,
        outDir: path.join(REPO_ROOT, "public-export-inside"),
      })
    ).toThrow(/source repository/i);

    const nonEmpty = makeTempDir("gwm-nonempty-");
    fs.writeFileSync(path.join(nonEmpty, "keep.txt"), "data", "utf8");

    expect(() =>
      exportPublicRepo({
        sourceDir: REPO_ROOT,
        outDir: nonEmpty,
        force: false,
      })
    ).toThrow(/not empty/i);
  });
});
