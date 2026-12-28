import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

function readRepoFile(relPath: string): string {
  const fullPath = path.join(REPO_ROOT, relPath);
  expect(fs.existsSync(fullPath), `Expected file to exist: ${relPath}`).toBe(true);
  return fs.readFileSync(fullPath, "utf8");
}

function readPackageScripts(): Record<string, string> {
  const pkg = JSON.parse(readRepoFile("package.json")) as {
    scripts?: Record<string, string>;
  };
  return pkg.scripts ?? {};
}

function extractPnpmScriptCalls(workflowContent: string): string[] {
  const matches = new Set<string>();
  const builtInSubcommands = new Set([
    "install",
    "i",
    "add",
    "remove",
    "update",
    "exec",
    "dlx",
    "store",
    "config",
    "env",
    "version",
    "run",
  ]);
  for (const line of workflowContent.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("#") || trimmed.startsWith("name:") || trimmed.startsWith("cache:")) {
      continue;
    }
    const regex = /(?:^|[\s&|;`])pnpm[ \t]+(?:run[ \t]+)?([a-zA-Z0-9:_-]+)/g;
    for (const match of trimmed.matchAll(regex)) {
      const cmd = match[1];
      if (!builtInSubcommands.has(cmd) && !cmd.startsWith("-")) {
        matches.add(cmd);
      }
    }
  }
  return [...matches];
}

function assertCleanYamlText(relPath: string, content: string): void {
  expect(content.trim().length, `${relPath} must not be empty`).toBeGreaterThan(0);
  expect(content.includes("\t"), `${relPath} must not contain raw tab indentation`).toBe(false);
}

function assertNoPrivateToolsOrSecrets(relPath: string, content: string): void {
  const forbiddenPatterns = [
    /ruler\.bat/i,
    /\.agents-ruler/i,
    /\.agentic-dev/i,
    /wiki_governance\.py/i,
    /wiki_lint\.py/i,
    /secrets\.(?!GITHUB_TOKEN\b)[A-Z0-9_]+/,
  ];
  for (const pattern of forbiddenPatterns) {
    expect(
      pattern.test(content),
      `${relPath} must not depend on private tools or unpublished secrets (${pattern})`
    ).toBe(false);
  }
}

function assertWorkflowPnpmScriptsExist(
  relPath: string,
  content: string,
  scripts: Record<string, string>
): void {
  const invokedScripts = extractPnpmScriptCalls(content);
  expect(invokedScripts.length).toBeGreaterThanOrEqual(4);
  for (const scriptName of invokedScripts) {
    expect(
      Object.prototype.hasOwnProperty.call(scripts, scriptName),
      `Workflow ${relPath} invokes unknown package.json script: ${scriptName}`
    ).toBe(true);
  }
}

describe("GitHub Actions CI workflow", () => {
  it("runs static oss check, frozen install, typecheck, tests, and build on Windows and Linux", () => {
    const relPath = ".github/workflows/ci.yml";
    const content = readRepoFile(relPath);
    const scripts = readPackageScripts();

    assertCleanYamlText(relPath, content);
    assertNoPrivateToolsOrSecrets(relPath, content);

    // Triggers on push and pull_request
    expect(content).toMatch(/^on:/m);
    expect(content).toMatch(/\bpush:/);
    expect(content).toMatch(/\bpull_request:/);

    // Cross-platform matrix: Windows and Linux
    expect(content).toContain("ubuntu-latest");
    expect(content).toContain("windows-latest");

    // Required verification steps matching repository scripts
    expect(content).toContain("pnpm install --frozen-lockfile");
    expect(content).toContain("pnpm check:oss");
    expect(content).toContain("pnpm typecheck");
    expect(content).toContain("pnpm test");
    expect(content).toContain("pnpm build");

    // Every pnpm script invoked in workflow must exist in package.json
    assertWorkflowPnpmScriptsExist(relPath, content, scripts);
  });
});

describe("GitHub Actions Windows tag release workflow", () => {
  it("validates tag/version match, verifies, packages NSIS + portable, generates SHA256SUMS.txt, and publishes GitHub Release with SmartScreen & source-build notes", () => {
    const relPath = ".github/workflows/release-windows.yml";
    const content = readRepoFile(relPath);
    const scripts = readPackageScripts();

    assertCleanYamlText(relPath, content);
    assertNoPrivateToolsOrSecrets(relPath, content);

    // Triggered by v* tags
    expect(content).toMatch(/^on:/m);
    expect(content).toMatch(/tags:/);
    expect(content).toMatch(/['"]?v\*['"]?/);

    // Runs on Windows with contents: write permission
    expect(content).toContain("windows-latest");
    expect(content).toMatch(/contents:\s*write/);

    // Verifies tag matches package.json version and src/version.ts HUB_VERSION
    expect(content).toContain("package.json");
    expect(content).toContain("src/version.ts");
    expect(content).toContain("HUB_VERSION");

    // Runs frozen install, static check, typecheck, test, and Windows packaging
    expect(content).toContain("pnpm install --frozen-lockfile");
    expect(content).toContain("pnpm check:oss");
    expect(content).toContain("pnpm typecheck");
    expect(content).toContain("pnpm test");
    expect(content).toContain("pnpm dist:win -- --publish never");

    // Generates SHA256SUMS.txt and references NSIS Setup + portable artifacts
    expect(content).toContain("SHA256SUMS.txt");
    expect(content).toContain("Gemini Web MCP Setup");
    expect(content).toContain("Gemini Web MCP ");

    // Publishes GitHub Release with SmartScreen notice and build-from-source instructions
    expect(content).toContain("gh release create");
    expect(content).toMatch(/SmartScreen/i);
    expect(content).toMatch(/Get-FileHash/i);
    expect(content).toMatch(/build from source|from source/i);

    // Every pnpm script invoked in workflow must exist in package.json
    assertWorkflowPnpmScriptsExist(relPath, content, scripts);
  });
});

describe("Open-source community templates, governance, and security reporting", () => {
  it("provides valid Issue templates, PR template, and Dependabot configuration", () => {
    const bugTemplate = readRepoFile(".github/ISSUE_TEMPLATE/bug_report.yml");
    assertCleanYamlText(".github/ISSUE_TEMPLATE/bug_report.yml", bugTemplate);
    expect(bugTemplate).toMatch(/^name:/m);
    expect(bugTemplate).toMatch(/^body:/m);
    expect(bugTemplate).toMatch(/bug/i);

    const featureTemplate = readRepoFile(".github/ISSUE_TEMPLATE/feature_request.yml");
    assertCleanYamlText(".github/ISSUE_TEMPLATE/feature_request.yml", featureTemplate);
    expect(featureTemplate).toMatch(/^name:/m);
    expect(featureTemplate).toMatch(/^body:/m);
    expect(featureTemplate).toMatch(/feature|enhancement/i);

    const issueConfig = readRepoFile(".github/ISSUE_TEMPLATE/config.yml");
    assertCleanYamlText(".github/ISSUE_TEMPLATE/config.yml", issueConfig);
    expect(issueConfig).toContain("blank_issues_enabled:");
    expect(issueConfig).toMatch(/security/i);

    const prTemplate = readRepoFile(".github/PULL_REQUEST_TEMPLATE.md");
    expect(prTemplate).toContain("pnpm check:oss");
    expect(prTemplate).toContain("pnpm typecheck");
    expect(prTemplate).toContain("pnpm test");
    expect(prTemplate).toContain("pnpm build");

    const dependabot = readRepoFile(".github/dependabot.yml");
    assertCleanYamlText(".github/dependabot.yml", dependabot);
    expect(dependabot).toMatch(/^version:\s*2/m);
    expect(dependabot).toContain('package-ecosystem: "npm"');
    expect(dependabot).toContain('package-ecosystem: "github-actions"');
  });

  it("provides Code of Conduct, initial Changelog aligned with current version, and Private Security Advisories guidance", () => {
    const coc = readRepoFile("CODE_OF_CONDUCT.md");
    expect(coc).toMatch(/Contributor Covenant/i);
    expect(coc).not.toMatch(/\[INSERT CONTACT METHOD\]/i);

    const pkg = JSON.parse(readRepoFile("package.json")) as { version: string };
    const changelog = readRepoFile("CHANGELOG.md");
    expect(changelog).toMatch(/^#\s+Changelog/m);
    expect(changelog).toContain(`[${pkg.version}]`);

    const security = readRepoFile("SECURITY.md");
    expect(security).toMatch(/GitHub Private Security Advisories/i);
    expect(security).toMatch(/Security.*Advisories|Report a vulnerability/i);
  });
});
