#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  BUILD_AND_VCS_EXCLUDED_DIRS,
  FORBIDDEN_STATE_FILES,
  LOCAL_PRIVATE_DIRS,
  checkOssReadiness,
} from "./check-oss-readiness.mjs";

export const DEFAULT_PUBLIC_AUTHOR_NAME = "Gemini Web MCP Maintainers";
export const DEFAULT_PUBLIC_AUTHOR_EMAIL = "maintainers@users.noreply.github.com";
export const DEFAULT_PUBLIC_COMMIT_MESSAGE = "Initial public release of Gemini Web MCP Hub";

/** Top-level files that exist only for local multi-agent governance and should be stripped on public export. */
export const PUBLIC_EXCLUDED_ROOT_FILES = new Set(["AGENTS.md", "CLAUDE.md"]);

/** Relative directory prefixes stripped on public export in addition to LOCAL_PRIVATE_DIRS. */
export const PUBLIC_EXCLUDED_REL_DIRS = new Set(["docs/agents"]);

const ALLOWED_ENV_FILES = new Set([".env.example", ".env.sample", ".env.template"]);
const BACKUP_OR_LOG_EXTS = new Set([".bak", ".orig", ".log"]);

function toPosixRel(rootDir, fullPath) {
  return path.relative(rootDir, fullPath).split(path.sep).join("/");
}

function isSubPath(parentDir, candidateDir) {
  const rel = path.relative(parentDir, candidateDir);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isExcludedDir(entryName, relPosix) {
  if (BUILD_AND_VCS_EXCLUDED_DIRS.has(entryName)) return true;
  if (LOCAL_PRIVATE_DIRS.has(entryName)) return true;
  if (PUBLIC_EXCLUDED_REL_DIRS.has(relPosix)) return true;
  return false;
}

function isExcludedFile(entryName, relPosix) {
  const lower = entryName.toLowerCase();
  if (relPosix === entryName && PUBLIC_EXCLUDED_ROOT_FILES.has(entryName)) return true;
  if (FORBIDDEN_STATE_FILES.has(lower)) return true;
  if (!ALLOWED_ENV_FILES.has(lower) && (lower === ".env" || lower.startsWith(".env."))) return true;
  if (BACKUP_OR_LOG_EXTS.has(path.extname(lower))) return true;
  return false;
}

function sanitizePublicGitignore(content) {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const filtered = content
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith(".agentic-dev/"));
  return filtered.join(eol);
}

function runGit(cwd, args, envExtra = {}) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...envExtra },
  }).trim();
}

export function exportPublicRepo(options = {}) {
  const sourceDir = path.resolve(options.sourceDir ?? process.cwd());
  if (!options.outDir || typeof options.outDir !== "string" || !options.outDir.trim()) {
    throw new Error("outDir is required (pass --out <target-directory>).");
  }
  const outDir = path.resolve(options.outDir);
  const force = Boolean(options.force);
  const initGit = options.initGit !== false;
  const verify = options.verify !== false;
  const authorName = (options.authorName ?? DEFAULT_PUBLIC_AUTHOR_NAME).trim();
  const authorEmail = (options.authorEmail ?? DEFAULT_PUBLIC_AUTHOR_EMAIL).trim();
  const commitMessage = (options.commitMessage ?? DEFAULT_PUBLIC_COMMIT_MESSAGE).trim();

  if (!authorName || !authorEmail) {
    throw new Error("authorName and authorEmail must be non-empty.");
  }

  const realSource = fs.realpathSync(sourceDir);
  if (isSubPath(sourceDir, outDir) || isSubPath(realSource, outDir)) {
    throw new Error(
      `Refusing to export into source repository or its subdirectory: ${outDir}`
    );
  }
  if (fs.existsSync(outDir)) {
    const realOut = fs.realpathSync(outDir);
    if (isSubPath(realOut, realSource)) {
      throw new Error(
        `Refusing to overwrite an ancestor directory of the source repository: ${outDir}`
      );
    }
    const existing = fs.readdirSync(outDir);
    if (existing.length > 0) {
      if (!force) {
        throw new Error(
          `Target directory is not empty: ${outDir} (pass --force to overwrite)`
        );
      }
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  }

  fs.mkdirSync(outDir, { recursive: true });

  const copiedFiles = [];
  const excludedEntries = [];
  const visitedDirs = new Set();

  function walkAndCopy(currentDir) {
    const realDir = fs.realpathSync(currentDir);
    if (visitedDirs.has(realDir)) return;
    visitedDirs.add(realDir);

    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const srcPath = path.join(currentDir, entry.name);
      const relPosix = toPosixRel(sourceDir, srcPath);

      if (entry.isDirectory()) {
        if (isExcludedDir(entry.name, relPosix)) {
          excludedEntries.push(relPosix + "/");
          continue;
        }
        walkAndCopy(srcPath);
        continue;
      }

      if (entry.isSymbolicLink()) {
        let stat;
        try {
          stat = fs.statSync(srcPath);
        } catch {
          excludedEntries.push(relPosix);
          continue;
        }
        if (stat.isDirectory()) {
          if (isExcludedDir(entry.name, relPosix)) {
            excludedEntries.push(relPosix + "/");
            continue;
          }
          walkAndCopy(srcPath);
          continue;
        }
        if (isExcludedFile(entry.name, relPosix)) {
          excludedEntries.push(relPosix);
          continue;
        }
        const destPath = path.join(outDir, relPosix);
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.copyFileSync(fs.realpathSync(srcPath), destPath);
        copiedFiles.push(relPosix);
        continue;
      }

      if (entry.isFile()) {
        if (isExcludedFile(entry.name, relPosix)) {
          excludedEntries.push(relPosix);
          continue;
        }
        const destPath = path.join(outDir, relPosix);
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        if (relPosix === ".gitignore") {
          const sanitized = sanitizePublicGitignore(fs.readFileSync(srcPath, "utf8"));
          fs.writeFileSync(destPath, sanitized, "utf8");
        } else {
          fs.copyFileSync(srcPath, destPath);
        }
        copiedFiles.push(relPosix);
      }
    }
  }

  walkAndCopy(sourceDir);

  let ossCheck = null;
  if (verify) {
    ossCheck = checkOssReadiness({ rootDir: outDir, strict: true });
    if (!ossCheck.ok) {
      const summary = ossCheck.violations
        .map((v) => `[${v.rule}] ${v.file}${v.line ? `:${v.line}` : ""}: ${v.message}`)
        .join("\n");
      throw new Error(`Strict OSS readiness check failed on exported tree:\n${summary}`);
    }
  }

  let gitInfo = null;
  if (initGit) {
    try {
      runGit(outDir, ["init", "-b", "main"]);
    } catch {
      runGit(outDir, ["init"]);
      runGit(outDir, ["symbolic-ref", "HEAD", "refs/heads/main"]);
    }
    runGit(outDir, ["config", "user.name", authorName]);
    runGit(outDir, ["config", "user.email", authorEmail]);
    runGit(outDir, ["add", "-A"]);

    const gitIdentityEnv = {
      GIT_AUTHOR_NAME: authorName,
      GIT_AUTHOR_EMAIL: authorEmail,
      GIT_COMMITTER_NAME: authorName,
      GIT_COMMITTER_EMAIL: authorEmail,
    };
    runGit(outDir, ["-c", "commit.gpgsign=false", "commit", "-m", commitMessage], gitIdentityEnv);

    const commitSha = runGit(outDir, ["rev-parse", "HEAD"]);
    const logLines = runGit(outDir, ["log", "--all", "--format=%an|%ae|%cn|%ce"])
      .split(/\r?\n/)
      .filter(Boolean);
    if (logLines.length !== 1) {
      throw new Error(`Expected exactly 1 commit in exported repo, found ${logLines.length}`);
    }
    gitInfo = {
      branch: "main",
      commitSha,
      commitCount: logLines.length,
      authorName,
      authorEmail,
    };
  }

  let version = "0.0.0";
  const exportedPkgPath = path.join(outDir, "package.json");
  if (fs.existsSync(exportedPkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(exportedPkgPath, "utf8"));
      if (typeof pkg.version === "string" && pkg.version.trim()) {
        version = pkg.version.trim();
      }
    } catch {
      // ignore parse failure
    }
  }

  return {
    ok: true,
    sourceDir,
    outDir,
    version,
    copiedFileCount: copiedFiles.length,
    excludedCount: excludedEntries.length,
    excludedEntries: excludedEntries.sort(),
    ossCheck,
    git: gitInfo,
  };
}

export function formatReleaseChecklist(result) {
  const tag = `v${result.version}`;
  return [
    "=== Public Release Checklist ===",
    `Exported directory : ${result.outDir}`,
    `Files exported     : ${result.copiedFileCount} (excluded ${result.excludedCount} private/build entries)`,
    `Strict OSS check   : ${result.ossCheck ? `PASSED (${result.ossCheck.scannedFiles} files, 0 violations)` : "skipped"}`,
    result.git
      ? `Clean Git history  : ${result.git.commitCount} commit on ${result.git.branch} (${result.git.commitSha.slice(0, 8)}) by ${result.git.authorName} <${result.git.authorEmail}>`
      : "Clean Git history  : skipped (--no-git)",
    "",
    "Next steps for maintainer:",
    "  1. Create an empty public GitHub repository (e.g. https://github.com/<owner>/gemini-web-mcp) with Private Security Advisories enabled.",
    "  2. Replace placeholder `OWNER` URLs in package.json and CONTRIBUTING.md (amend the initial commit if updated).",
    `  3. Push the clean initial commit:`,
    `       cd "${result.outDir}"`,
    `       git remote add origin https://github.com/<owner>/gemini-web-mcp.git`,
    `       git push -u origin main`,
    `  4. Push the release tag to trigger .github/workflows/release-windows.yml:`,
    `       git tag ${tag}`,
    `       git push origin ${tag}`,
    `  5. Confirm GitHub Actions CI passes on Linux + Windows and verify the GitHub Release contains:`,
    `       - Gemini Web MCP Setup ${result.version}.exe`,
    `       - Gemini Web MCP ${result.version}.exe`,
    `       - SHA256SUMS.txt`,
  ].join("\n");
}

function parseCliArgs(argv) {
  const opts = {
    sourceDir: process.cwd(),
    outDir: "",
    force: false,
    initGit: true,
    verify: true,
    json: false,
    authorName: DEFAULT_PUBLIC_AUTHOR_NAME,
    authorEmail: DEFAULT_PUBLIC_AUTHOR_EMAIL,
    commitMessage: DEFAULT_PUBLIC_COMMIT_MESSAGE,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--out" || arg === "-o") {
      opts.outDir = argv[++i] ?? "";
    } else if (arg === "--source") {
      opts.sourceDir = argv[++i] ?? "";
    } else if (arg === "--author-name") {
      opts.authorName = argv[++i] ?? "";
    } else if (arg === "--author-email") {
      opts.authorEmail = argv[++i] ?? "";
    } else if (arg === "--message" || arg === "-m") {
      opts.commitMessage = argv[++i] ?? "";
    } else if (arg === "--force") {
      opts.force = true;
    } else if (arg === "--no-git") {
      opts.initGit = false;
    } else if (arg === "--skip-verify") {
      opts.verify = false;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        [
          "Usage: node scripts/export-public-repo.mjs --out <dir> [options]",
          "",
          "Options:",
          "  --out, -o <dir>          Target directory outside the source repository (required)",
          "  --source <dir>           Source repository root (default: cwd)",
          "  --force                  Overwrite target directory if non-empty",
          "  --no-git                 Skip initializing a clean Git repository",
          `  --author-name <name>     Initial commit author name (default: "${DEFAULT_PUBLIC_AUTHOR_NAME}")`,
          `  --author-email <email>   Initial commit author email (default: "${DEFAULT_PUBLIC_AUTHOR_EMAIL}")`,
          "  --message, -m <msg>      Initial commit message",
          "  --skip-verify            Skip running strict OSS readiness check after export",
          "  --json                   Emit machine-readable JSON result",
        ].join("\n")
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function runCli() {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    const result = exportPublicRepo(opts);
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(formatReleaseChecklist(result));
    }
    process.exit(0);
  } catch (err) {
    console.error(`Public repo export failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli();
}
