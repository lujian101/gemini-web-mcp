import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const SCRIPT_PATH = path.join(REPO_ROOT, "scripts", "check-oss-readiness.mjs");

interface ReadinessViolation {
  rule: string;
  file: string;
  line?: number;
  message: string;
  sample?: string;
}

interface ReadinessResult {
  ok: boolean;
  rootDir: string;
  strict: boolean;
  scannedFiles: number;
  violations: ReadinessViolation[];
}

interface GuardModule {
  OSS_CHECK_RULES: Record<string, string>;
  checkOssReadiness: (options?: {
    rootDir?: string;
    strict?: boolean;
    extraDenyTerms?: string[];
  }) => ReadinessResult;
}

async function loadGuard(): Promise<GuardModule> {
  return (await import("../scripts/check-oss-readiness.mjs")) as GuardModule;
}

function writeText(root: string, relPath: string, content: string): void {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
}

function createMinimalValidFixture(root: string): void {
  writeText(
    root,
    "package.json",
    JSON.stringify(
      {
        name: "gemini-web-mcp",
        version: "1.2.3",
        license: "MIT",
        dependencies: {
          "@modelcontextprotocol/sdk": "^1.32.2",
          express: "^5.1.0",
        },
        devDependencies: {
          typescript: "^5.9.0",
        },
      },
      null,
      2
    )
  );
  writeText(root, "src/version.ts", 'export const HUB_VERSION = "1.2.3";\n');
  writeText(
    root,
    "src/config.ts",
    ['export const DEFAULT_HOST = "127.0.0.1";', "export const DEFAULT_PORT = 48800;"].join("\n")
  );
  writeText(
    root,
    "src/core/runtime-environment.ts",
    [
      "export const RUNTIME_ENVIRONMENT_FIELD_IDS = [",
      '  "system",',
      '  "architecture",',
      '  "interpreter",',
      '  "encoding",',
      '  "limits",',
      "] as const;",
    ].join("\n")
  );
  writeText(
    root,
    "src/core/i18n.ts",
    'export const DEFAULT_LOCALE_PREFERENCE: LocalePreference = "system";\n'
  );
  writeText(
    root,
    "src/core/mcp-server.ts",
    'import { HUB_VERSION } from "../version.js";\nconst s = new McpServer({ name: "hub", version: HUB_VERSION });\n'
  );
  writeText(
    root,
    "src/core/user-config.ts",
    [
      "export const DEFAULT_USER_CONFIG: UserConfig = {",
      "  version: 2,",
      "  host: DEFAULT_HOST,",
      "  port: DEFAULT_PORT,",
      '  domainMode: "tailscale-auto", // comment with https://example.com',
      '  customPublicUrl: "",',
      "  approvalTimeoutSeconds: 15,",
      "  runtimeEnvironmentFields: [...RUNTIME_ENVIRONMENT_FIELD_IDS],",
      "  managementEnabled: false,",
      "  locale: DEFAULT_LOCALE_PREFERENCE,",
      "};",
    ].join("\n")
  );
  writeText(
    root,
    "config.example.json",
    JSON.stringify(
      {
        version: 2,
        host: "127.0.0.1",
        port: 48800,
        domainMode: "tailscale-auto",
        customPublicUrl: "",
        approvalTimeoutSeconds: 15,
        runtimeEnvironmentFields: ["system", "architecture", "interpreter", "encoding", "limits"],
        managementEnabled: false,
        locale: "system",
      },
      null,
      2
    )
  );
  writeText(
    root,
    "README.md",
    [
      "# Example",
      "Endpoint: https://my-laptop.your-tailnet.ts.net/mcp",
      "Wildcard: *.ts.net and https://example.tailnet.ts.net/health",
      "Windows example: C:\\Projects\\my-app and C:\\Program Files\\Tailscale\\tailscale.exe",
      "Contact placeholder: security@example.com",
      "Maintainer note: 项目维护者在 2026-12-22 确认了设计边界。",
      "Non-person note: 项目维护者（可选）、作者：社区。",
    ].join("\n")
  );
}

describe("OSS readiness & sanitization guard script", () => {
  const tempDirs: string[] = [];
  let savedDenyEnv: string | undefined;

  function makeFixture(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gwm-oss-check-"));
    tempDirs.push(dir);
    createMinimalValidFixture(dir);
    return dir;
  }

  beforeEach(() => {
    savedDenyEnv = process.env.OSS_CHECK_DENY_TERMS;
    delete process.env.OSS_CHECK_DENY_TERMS;
  });

  afterEach(() => {
    if (savedDenyEnv === undefined) {
      delete process.env.OSS_CHECK_DENY_TERMS;
    } else {
      process.env.OSS_CHECK_DENY_TERMS = savedDenyEnv;
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("passes on a clean fixture containing legitimate placeholders and non-person notes", async () => {
    const { checkOssReadiness } = await loadGuard();
    const dir = makeFixture();

    const result = checkOssReadiness({ rootDir: dir });

    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
    expect(result.scannedFiles).toBeGreaterThanOrEqual(8);
  });

  it("detects personal paths (incl. file://, non-ASCII, OneDrive), OEM hostnames, and maintainer names", async () => {
    const { checkOssReadiness, OSS_CHECK_RULES } = await loadGuard();
    const dir = makeFixture();
    const winHome = ["C:", "Users", "alice_real", "workspace"].join("\\\\");
    const winCjk = ["C:", "Users", "王五", "docs"].join("\\");
    const unixHome = ["", "Users", "bob_real", "code"].join("/");
    const fileUrlHome = "file://" + ["", "Users", "carol_real", "repo"].join("/");
    const localDev = ["D:", "Local" + "Dev", "secret-proj"].join("\\\\");
    const oneDrivePersonal = ["C:", "Users", "user", "One" + "Drive - Personal", "notes.md"].join(
      "\\"
    );
    const host = "WIN-" + "AB12CD34EF5";

    writeText(
      dir,
      "tests/sample.test.ts",
      [
        `const winHome = "${winHome}";`,
        `const winCjk = "${winCjk}";`,
        `const unixHome = "${unixHome}";`,
        `const fileUrl = "${fileUrlHome}";`,
        `const localDev = "${localDev}";`,
        `const oneDrive = "${oneDrivePersonal}";`,
        `const host = "${host}";`,
      ].join("\n")
    );
    writeText(
      dir,
      "docs/adr/0099-sample.md",
      [
        `${"项目维护者" + "张三" + "在 2026-12-22"} 的讨论中确认采用此方案。`,
        `${"**作者**：" + "李四"}，负责初稿。`,
        `${"项目维护者：" + "AliceDev"}。`,
      ].join("\n")
    );

    const result = checkOssReadiness({ rootDir: dir });

    expect(result.ok).toBe(false);
    const pathNameViolations = result.violations.filter(
      (v) => v.rule === OSS_CHECK_RULES.PERSONAL_PATH_OR_NAME
    );
    expect(pathNameViolations.length).toBeGreaterThanOrEqual(10);
    expect(
      pathNameViolations.filter((v) => v.file === "docs/adr/0099-sample.md").length
    ).toBeGreaterThanOrEqual(3);
  });

  it("detects non-example .ts.net domains while allowing documented placeholders", async () => {
    const { checkOssReadiness, OSS_CHECK_RULES } = await loadGuard();
    const dir = makeFixture();
    const leakedTailnet = ["workstation", "tail9a8b7c", "ts", "net"].join(".");
    const leakedCorp = ["devbox", "acme-corp", "ts", "net"].join(".");
    writeText(
      dir,
      "docs/network.md",
      [
        "Allowed: https://example.tailnet.ts.net/mcp",
        "Allowed: https://laptop.example.ts.net/mcp",
        "Allowed: https://my-laptop.your-tailnet.ts.net/mcp",
        `Leaked: https://${leakedTailnet}/mcp`,
        `Leaked: https://${leakedCorp}/mcp`,
      ].join("\n")
    );

    const result = checkOssReadiness({ rootDir: dir });

    expect(result.ok).toBe(false);
    const domainViolations = result.violations.filter(
      (v) => v.rule === OSS_CHECK_RULES.NON_EXAMPLE_TS_NET_DOMAIN
    );
    expect(domainViolations).toHaveLength(2);
    expect(domainViolations.map((v) => v.sample)).toEqual(
      expect.arrayContaining([leakedTailnet, leakedCorp])
    );
  });

  it("detects personal email addresses while allowing RFC 2606 example domains", async () => {
    const { checkOssReadiness, OSS_CHECK_RULES } = await loadGuard();
    const dir = makeFixture();
    const leakedQq = ["developer.private", "qq.com"].join("@");
    const leakedGmail = ["real.person", "gmail.com"].join("@");
    writeText(
      dir,
      "docs/contact.md",
      [
        "Allowed: maintainer@example.com",
        "Allowed: 12345+dev@users.noreply.github.com",
        `Leaked: ${leakedQq}`,
        `Leaked: ${leakedGmail}`,
      ].join("\n")
    );

    const result = checkOssReadiness({ rootDir: dir });

    expect(result.ok).toBe(false);
    const emailViolations = result.violations.filter(
      (v) => v.rule === OSS_CHECK_RULES.PERSONAL_EMAIL
    );
    expect(emailViolations).toHaveLength(2);
  });

  it("detects leaked credentials, encrypted private keys, and Google session cookies", async () => {
    const { checkOssReadiness, OSS_CHECK_RULES } = await loadGuard();
    const dir = makeFixture();
    const fakeGithubPat = "ghp_" + "9X4mK2pQ7vR8wL3nT6bC1dF5hJ0s";
    const fakePsid = "__Secure-1PSID=" + "g.a000K9mP4xQ7rL2vN8wB5cD1eF6hJ3kM9nP2qR5sT8uV";
    const fakeOsid = "__Secure-OSID=" + "g.a000M8nQ5yR8sM3wO9xC6dE2fG7iK4lN0oQ3rS6tU9vW";
    const fakePemHeader = "-----BEGIN " + "PRIVATE KEY-----";
    const fakeEncPemHeader = "-----BEGIN " + "ENCRYPTED PRIVATE KEY-----";
    const fakeMgmtToken = "gwm_local_" + "9xK2mP7qR4vL8nT3bC6dF1hJ";
    writeText(
      dir,
      "docs/leaked-secrets.md",
      [fakeGithubPat, fakePsid, fakeOsid, fakePemHeader, fakeEncPemHeader, fakeMgmtToken].join("\n")
    );

    const result = checkOssReadiness({ rootDir: dir });

    expect(result.ok).toBe(false);
    const credViolations = result.violations.filter(
      (v) => v.rule === OSS_CHECK_RULES.CREDENTIAL_PATTERN
    );
    expect(credViolations.length).toBeGreaterThanOrEqual(6);
  });

  it("allows explicit synthetic test fixtures in tests/ while still blocking real tokens and src/ leaks", async () => {
    const { checkOssReadiness, OSS_CHECK_RULES } = await loadGuard();
    const dir = makeFixture();
    writeText(
      dir,
      "tests/redaction.test.ts",
      `const okFake = "${"gwm_local_" + "FakeToken1234567890"}";\n`
    );
    expect(checkOssReadiness({ rootDir: dir }).ok).toBe(true);

    writeText(
      dir,
      "tests/leaked-in-test.test.ts",
      `const realLike = "${"ghp_" + "9X4mK2pQ7vR8wL3nT6bC1dF5hJ0s"}";\n`
    );
    expect(
      checkOssReadiness({ rootDir: dir }).violations.some(
        (v) =>
          v.rule === OSS_CHECK_RULES.CREDENTIAL_PATTERN && v.file === "tests/leaked-in-test.test.ts"
      )
    ).toBe(true);

    const srcDir = makeFixture();
    writeText(
      srcDir,
      "src/leaked.ts",
      `export const k = "${"gwm_local_" + "FakeToken1234567890"}";\n`
    );
    expect(
      checkOssReadiness({ rootDir: srcDir }).violations.some(
        (v) => v.rule === OSS_CHECK_RULES.CREDENTIAL_PATTERN && v.file === "src/leaked.ts"
      )
    ).toBe(true);
  });

  it("supports extraDenyTerms for maintainer-local privacy checks", async () => {
    const { checkOssReadiness, OSS_CHECK_RULES } = await loadGuard();
    const dir = makeFixture();
    writeText(dir, "docs/notes.md", "Configured on custom-private-alias host.\n");

    expect(checkOssReadiness({ rootDir: dir }).ok).toBe(true);
    const res = checkOssReadiness({ rootDir: dir, extraDenyTerms: ["custom-private-alias"] });
    expect(res.ok).toBe(false);
    expect(res.violations.some((v) => v.rule === OSS_CHECK_RULES.PERSONAL_PATH_OR_NAME)).toBe(true);
  });

  it("detects forbidden runtime state files case-insensitively and catches symlinks", async () => {
    const { checkOssReadiness, OSS_CHECK_RULES } = await loadGuard();
    const dir = makeFixture();
    writeText(dir, "Auth-State.json", "{}");
    writeText(dir, "nested/mcp-bridges.json", "{}");
    writeText(dir, ".ENV", "SECRET=1\n");

    const result = checkOssReadiness({ rootDir: dir });

    expect(result.ok).toBe(false);
    const stateViolations = result.violations.filter(
      (v) => v.rule === OSS_CHECK_RULES.FORBIDDEN_STATE_FILE
    );
    expect(stateViolations.map((v) => v.file).sort()).toEqual([
      ".ENV",
      "Auth-State.json",
      "nested/mcp-bridges.json",
    ]);

    // Symlink pointing to an external forbidden state file (skipped only if OS blocks symlinks)
    const linkDir = makeFixture();
    const externalDir = fs.mkdtempSync(path.join(os.tmpdir(), "gwm-oss-ext-"));
    tempDirs.push(externalDir);
    const externalSecret = path.join(externalDir, "hub-state.json");
    fs.writeFileSync(externalSecret, "{}", "utf8");
    let symlinkCreated = false;
    try {
      fs.symlinkSync(externalSecret, path.join(linkDir, "linked-state.txt"));
      symlinkCreated = true;
    } catch {
      // Unprivileged Windows without Developer Mode may forbid file symlinks
    }
    if (symlinkCreated) {
      const linkRes = checkOssReadiness({ rootDir: linkDir });
      expect(linkRes.ok).toBe(false);
      expect(
        linkRes.violations.some(
          (v) => v.rule === OSS_CHECK_RULES.FORBIDDEN_STATE_FILE && v.file === "linked-state.txt"
        )
      ).toBe(true);
    }
  });

  it("flags private governance directories and backup files in --strict mode while ignoring them locally", async () => {
    const { checkOssReadiness, OSS_CHECK_RULES } = await loadGuard();
    const dir = makeFixture();
    writeText(dir, ".agentic-dev/notes.md", "internal\n");
    writeText(dir, "AGENTS.md.bak", "backup\n");

    expect(checkOssReadiness({ rootDir: dir }).ok).toBe(true);

    const strictRes = checkOssReadiness({ rootDir: dir, strict: true });
    expect(strictRes.ok).toBe(false);
    const publicViolations = strictRes.violations.filter(
      (v) => v.rule === OSS_CHECK_RULES.FORBIDDEN_PUBLIC_ARTIFACT
    );
    expect(publicViolations.map((v) => v.file).sort()).toEqual([".agentic-dev", "AGENTS.md.bak"]);
  });

  it("detects version mismatch and missing or bypassed HUB_VERSION imports across consumers", async () => {
    const { checkOssReadiness, OSS_CHECK_RULES } = await loadGuard();
    const dir = makeFixture();
    writeText(dir, "src/version.ts", 'export const HUB_VERSION: string = "9.9.9";\n');
    writeText(
      dir,
      "src/core/mcp-server.ts",
      '// comment mentions HUB_VERSION\nconst s = new McpServer({ name: "hub", version: "0.1.0" });\n'
    );

    const result = checkOssReadiness({ rootDir: dir });

    expect(result.ok).toBe(false);
    const versionViolations = result.violations.filter(
      (v) => v.rule === OSS_CHECK_RULES.VERSION_CONSISTENCY
    );
    expect(versionViolations.length).toBeGreaterThanOrEqual(3);
  });

  it("detects missing, extra, literal-drifted, and imported-constant-drifted fields in config.example.json", async () => {
    const { checkOssReadiness, OSS_CHECK_RULES } = await loadGuard();
    const dir = makeFixture();
    writeText(
      dir,
      "config.example.json",
      JSON.stringify(
        {
          version: 2,
          host: "::1",
          port: 9999,
          domainMode: "tailscale-auto",
          customPublicUrl: "",
          approvalTimeoutSeconds: 99,
          runtimeEnvironmentFields: [],
          managementEnabled: false,
          locale: "en-US",
          extraStaleField: true,
        },
        null,
        2
      )
    );

    const result = checkOssReadiness({ rootDir: dir });

    expect(result.ok).toBe(false);
    const configViolations = result.violations.filter(
      (v) => v.rule === OSS_CHECK_RULES.EXAMPLE_CONFIG_ALIGNMENT
    );
    // host (DEFAULT_HOST), port (DEFAULT_PORT), approvalTimeoutSeconds, runtimeEnvironmentFields, locale, extraStaleField
    expect(configViolations.length).toBeGreaterThanOrEqual(6);
  });

  it("detects floating latest, wildcard, alias, and empty lockfile dependency specifiers", async () => {
    const { checkOssReadiness, OSS_CHECK_RULES } = await loadGuard();
    const dir = makeFixture();
    writeText(
      dir,
      "package.json",
      JSON.stringify(
        {
          name: "gemini-web-mcp",
          version: "1.2.3",
          dependencies: {
            "@modelcontextprotocol/sdk": "latest",
            express: "*",
            zod: "x",
            aliased: "npm:foo@latest",
          },
        },
        null,
        2
      )
    );
    writeText(
      dir,
      "pnpm-lock.yaml",
      [
        "importers:",
        "  .:",
        "    dependencies:",
        "      '@modelcontextprotocol/sdk':",
        "        specifier: latest",
        "        version: 1.32.2",
        "      empty-dep:",
        "        specifier: ''",
        "        version: 1.0.0",
      ].join("\n")
    );

    const result = checkOssReadiness({ rootDir: dir });

    expect(result.ok).toBe(false);
    const depViolations = result.violations.filter(
      (v) => v.rule === OSS_CHECK_RULES.FLOATING_DEPENDENCY
    );
    expect(depViolations.length).toBeGreaterThanOrEqual(6);
  });

  it("supports CLI execution with --strict and exit code 0/1", () => {
    const cleanDir = makeFixture();
    const cleanOut = execFileSync(
      process.execPath,
      [SCRIPT_PATH, "--root", cleanDir, "--strict", "--json"],
      { encoding: "utf8" }
    );
    const parsedClean = JSON.parse(cleanOut) as ReadinessResult;
    expect(parsedClean.ok).toBe(true);
    expect(parsedClean.strict).toBe(true);

    writeText(cleanDir, "hub-state.json", "{}");
    let failedExitCode = 0;
    let failedStdout = "";
    try {
      execFileSync(process.execPath, [SCRIPT_PATH, "--root", cleanDir, "--json"], {
        encoding: "utf8",
      });
    } catch (err) {
      const e = err as { status?: number; stdout?: string };
      failedExitCode = e.status ?? -1;
      failedStdout = e.stdout ?? "";
    }
    expect(failedExitCode).toBe(1);
    const parsedFailed = JSON.parse(failedStdout) as ReadinessResult;
    expect(parsedFailed.ok).toBe(false);
    expect(parsedFailed.violations.some((v) => v.rule === "forbidden-state-file")).toBe(true);
  });

  it("passes cleanly against the real repository workspace", async () => {
    const { checkOssReadiness } = await loadGuard();
    const result = checkOssReadiness({ rootDir: REPO_ROOT });

    expect(result.violations).toEqual([]);
    expect(result.ok).toBe(true);
  });
});
