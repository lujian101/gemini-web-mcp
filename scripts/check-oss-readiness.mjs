#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const OSS_CHECK_RULES = Object.freeze({
  PERSONAL_PATH_OR_NAME: "personal-path-or-name",
  NON_EXAMPLE_TS_NET_DOMAIN: "non-example-ts-net-domain",
  PERSONAL_EMAIL: "personal-email",
  CREDENTIAL_PATTERN: "credential-pattern",
  FORBIDDEN_STATE_FILE: "forbidden-state-file",
  FORBIDDEN_PUBLIC_ARTIFACT: "forbidden-public-artifact",
  VERSION_CONSISTENCY: "version-consistency",
  EXAMPLE_CONFIG_ALIGNMENT: "example-config-alignment",
  FLOATING_DEPENDENCY: "floating-dependency",
});

export const BUILD_AND_VCS_EXCLUDED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "dist-renderer",
  "release",
  "coverage",
  ".vite",
]);

export const LOCAL_PRIVATE_DIRS = new Set([
  ".agentic-dev",
  ".agents-ruler",
  ".agents",
  "_archive",
  ".scratch",
  ".claude",
  ".codex",
  ".opencode",
  ".zcode",
  ".cursor",
  ".gemini",
]);

export const DEFAULT_EXCLUDED_DIRS = new Set([
  ...BUILD_AND_VCS_EXCLUDED_DIRS,
  ...LOCAL_PRIVATE_DIRS,
]);

export const FORBIDDEN_STATE_FILES = new Set([
  "config.json",
  "auth-state.json",
  "hub-state.json",
  "approvals.json",
  "skills-state.json",
  "mcp-bridges.json",
  "activity-log.json",
  "gemini-web-cookie.json",
  "management-auth.json",
  "management-drafts.json",
  "prompt-versions.json",
]);

const ALLOWED_ENV_FILES = new Set([".env.example", ".env.sample", ".env.template"]);
const LOCKFILES = new Set(["pnpm-lock.yaml", "package-lock.json", "yarn.lock"]);
const BACKUP_EXTS = new Set([".bak", ".orig"]);
const BINARY_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".ico",
  ".icns",
  ".exe",
  ".msi",
  ".dmg",
  ".zip",
  ".tar",
  ".gz",
  ".7z",
  ".woff",
  ".woff2",
  ".ttf",
  ".eot",
  ".pdf",
  ".mp3",
  ".mp4",
  ".wav",
  ".bin",
]);

const ALLOWED_PLACEHOLDER_WIN_USERS = new Set([
  "user",
  "username",
  "your-user",
  "yourname",
  "example",
  "public",
  "default",
  "runneradmin",
  "...",
  "…",
]);

const ALLOWED_PLACEHOLDER_UNIX_USERS = new Set([
  "user",
  "username",
  "your-user",
  "yourname",
  "example",
  "runner",
  "ubuntu",
  "...",
  "…",
]);

const ALLOWED_TS_NET_TAILNET_LABELS = new Set([
  "example",
  "tailnet",
  "your-tailnet",
  "demo-tailnet",
  "example-tailnet",
  "test-tailnet",
  "sample",
  "demo",
  "placeholder",
]);

const ALLOWED_EMAIL_DOMAINS = new Set([
  "example.com",
  "example.org",
  "example.net",
  "users.noreply.github.com",
  "example.tailnet.ts.net",
  "localhost.localdomain",
]);

const ALLOWED_EMAIL_DOMAIN_SUFFIXES = [
  ".example",
  ".invalid",
  ".test",
  ".example.com",
  ".example.org",
  ".example.net",
];

const NON_PERSON_ATTRIBUTION_TOKENS = new Set([
  "团队",
  "成员",
  "本人",
  "贡献者",
  "维护者",
  "项目维护者",
  "负责人",
  "项目负责人",
  "未知",
  "匿名",
  "自动",
  "群体",
  "角色",
  "账号",
  "身份",
  "代表",
  "自行",
  "亲自",
  "联合",
  "共同",
  "随后",
  "已经",
  "此前",
  "目前",
  "当前",
  "可选",
  "社区",
  "待定",
  "待确认",
  "待补充",
  "见下",
  "无",
  "暂无",
  "开源",
  "公共",
  "官方",
  "contributors",
  "contributor",
  "maintainer",
  "maintainers",
  "team",
  "owner",
  "unknown",
  "anonymous",
  "example",
  "community",
  "optional",
  "tbd",
  "none",
  "gemini",
  "github",
  "project",
]);

const HUB_VERSION_CONSUMERS = [
  "src/core/mcp-server.ts",
  "src/core/management-server.ts",
  "src/core/management-mcp.ts",
  "src/core/management-query.ts",
  "src/core/app-icon.ts",
];

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const FLOATING_DEP_SPECS = new Set(["", "latest", "*", "x", "next", "canary", "beta", "alpha"]);
const SYNTHETIC_TEST_SECRET_RE = /fake|forged|dummy|mock|example|test_token|abcdefghij|0123456789/i;

const CREDENTIAL_RULES = [
  {
    label: "private key block",
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/g,
  },
  {
    label: "GitHub token",
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  },
  {
    label: "GitHub fine-grained PAT",
    regex: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  },
  {
    label: "Google API key",
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/g,
  },
  {
    label: "AWS access key",
    regex: /\bAKIA[0-9A-Z]{16}\b/g,
  },
  {
    label: "Slack token",
    regex: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g,
  },
  {
    label: "sk- API secret key",
    regex: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    label: "Hub runtime/management token",
    regex: /\b(?:gem_at|gem_rt|gemadmin|gwm_local)_[A-Za-z0-9_-]{12,}\b/g,
  },
  {
    label: "Tailscale auth/API key",
    regex: /\btskey-(?:auth|api|client)-[A-Za-z0-9_-]{12,}\b/g,
  },
  {
    label: "Google session cookie",
    regex: /\b__Secure-(?:[13]PSID(?:TS|CC)?|[13]PAPISID|OSID|ENID)=[A-Za-z0-9._-]{24,}/g,
  },
];

function addViolation(violations, rule, file, message, extra = {}) {
  const entry = { rule, file, message };
  if (extra.line !== undefined) entry.line = extra.line;
  if (extra.sample !== undefined) entry.sample = extra.sample;
  violations.push(entry);
}

function toPosixRel(rootDir, fullPath) {
  return path.relative(rootDir, fullPath).split(path.sep).join("/");
}

function isBinaryBuffer(buf) {
  const limit = Math.min(buf.length, 8192);
  for (let i = 0; i < limit; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function isForbiddenStateFileName(baseName) {
  const lower = baseName.toLowerCase();
  if (FORBIDDEN_STATE_FILES.has(lower)) return true;
  if (ALLOWED_ENV_FILES.has(lower)) return false;
  return lower === ".env" || lower.startsWith(".env.");
}

function isAllowedEmailDomain(domain) {
  const lower = domain.toLowerCase();
  if (ALLOWED_EMAIL_DOMAINS.has(lower)) return true;
  return ALLOWED_EMAIL_DOMAIN_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

function isAllowedTsNetDomain(hostname) {
  const lower = hostname.toLowerCase();
  if (!lower.endsWith(".ts.net")) return true;
  const stem = lower.slice(0, -".ts.net".length);
  const labels = stem.split(".").filter(Boolean);
  if (labels.length === 0) return true;
  const tailnetLabel = labels[labels.length - 1];
  return ALLOWED_TS_NET_TAILNET_LABELS.has(tailnetLabel);
}

function isFloatingDepSpec(rawSpec) {
  const spec = typeof rawSpec === "string" ? rawSpec.trim().toLowerCase() : "";
  if (FLOATING_DEP_SPECS.has(spec)) return true;
  if (/^npm:.+@(?:latest|\*|x|next|canary|beta|alpha)$/.test(spec)) return true;
  return false;
}

function maskSample(raw) {
  if (raw.length <= 24) return raw;
  return `${raw.slice(0, 12)}...${raw.slice(-6)}`;
}

function scanUserHomeMatches(line, regex, allowedUsers, label, relPath, lineNo, violations) {
  for (const match of line.matchAll(regex)) {
    const rawUser = match[1];
    const user = rawUser.toLowerCase();
    if (!allowedUsers.has(user)) {
      addViolation(
        violations,
        OSS_CHECK_RULES.PERSONAL_PATH_OR_NAME,
        relPath,
        `${label} detected (${rawUser})`,
        { line: lineNo, sample: match[0].trim() }
      );
    }
  }
}

function scanTextLines(relPath, content, extraDenyTerms, violations) {
  const isTestFile = relPath.startsWith("tests/") || relPath.includes("/tests/");
  const lines = content.split(/\r?\n/);

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNo = idx + 1;
    const line = lines[idx];

    // 1a. Windows user-profile absolute path (supports non-ASCII usernames & escaped backslashes)
    scanUserHomeMatches(
      line,
      /(?:^|[^A-Za-z0-9_])[A-Za-z]:(?:[/\\]{1,4})Users(?:[/\\]{1,4})([^\s/\\"'`<>|:;,()[\]{}]+)/gi,
      ALLOWED_PLACEHOLDER_WIN_USERS,
      "Personal Windows user directory path",
      relPath,
      lineNo,
      violations
    );

    // 1b. macOS/Linux user-home absolute path (including file:// URLs and non-ASCII usernames)
    scanUserHomeMatches(
      line,
      /(?:^|[^A-Za-z0-9_/.]|file:\/\/)\/(?:Users|home)\/([^\s/\\"'`<>|:;,()[\]{}]+)/g,
      ALLOWED_PLACEHOLDER_UNIX_USERS,
      "Personal Unix home directory path",
      relPath,
      lineNo,
      violations
    );

    // 1c. Personal local/cloud workspace roots (including "OneDrive - Personal" / org sync folders)
    const personalRootRe =
      /(?:^|[^A-Za-z0-9_])[A-Za-z]:(?:[/\\]{1,4})(?:LocalDev|OneDrive|Documents and Settings)\b|(?:[/\\])OneDrive(?:\s*-\s*[^/\\"'`\r\n]+)?(?:[/\\])/gi;
    for (const match of line.matchAll(personalRootRe)) {
      addViolation(
        violations,
        OSS_CHECK_RULES.PERSONAL_PATH_OR_NAME,
        relPath,
        "Personal local workspace or cloud-drive path detected",
        { line: lineNo, sample: match[0].trim() }
      );
    }

    // 1d. Windows OEM machine hostnames
    const oemHostRe = /\b(?:WIN-[A-Z0-9]{8,}|DESKTOP-[A-Z0-9]{6,}|LAPTOP-[A-Z0-9]{6,})\b/g;
    for (const match of line.matchAll(oemHostRe)) {
      addViolation(
        violations,
        OSS_CHECK_RULES.PERSONAL_PATH_OR_NAME,
        relPath,
        "Personal OEM machine hostname detected",
        { line: lineNo, sample: match[0] }
      );
    }

    // 1e. Maintainer real-name attribution in docs/prose
    const proseAttrRe =
      /(?:项目维护者|项目负责人|主程序|报告人|作者)[：:\s]*([\u4e00-\u9fa5]{2,3})(?:在\s*\d{4}|于\s*\d{4}|确认|提出|主导|负责|编写|签署)/g;
    for (const match of line.matchAll(proseAttrRe)) {
      const candidate = match[1];
      if (!NON_PERSON_ATTRIBUTION_TOKENS.has(candidate)) {
        addViolation(
          violations,
          OSS_CHECK_RULES.PERSONAL_PATH_OR_NAME,
          relPath,
          `Personal name attribution detected (${candidate})`,
          { line: lineNo, sample: match[0] }
        );
      }
    }

    const labelAttrRe =
      /(?:\*{0,2}(?:项目维护者|项目负责人|报告人|作者)\*{0,2})\s*(?:[：:]\s*|（|\()([\u4e00-\u9fa5]{2,4}|[A-Za-z][A-Za-z0-9._-]{2,20})(?=[）)，。、；：:\s]|$)/g;
    for (const match of line.matchAll(labelAttrRe)) {
      const candidate = match[1];
      if (
        !NON_PERSON_ATTRIBUTION_TOKENS.has(candidate.toLowerCase()) &&
        !NON_PERSON_ATTRIBUTION_TOKENS.has(candidate)
      ) {
        addViolation(
          violations,
          OSS_CHECK_RULES.PERSONAL_PATH_OR_NAME,
          relPath,
          `Personal name or account attribution detected (${candidate})`,
          { line: lineNo, sample: match[0].trim() }
        );
      }
    }

    // 1f. Optional caller-provided deny terms (e.g. OSS_CHECK_DENY_TERMS)
    if (extraDenyTerms.length > 0) {
      const lowerLine = line.toLowerCase();
      for (const term of extraDenyTerms) {
        if (term && lowerLine.includes(term.toLowerCase())) {
          addViolation(
            violations,
            OSS_CHECK_RULES.PERSONAL_PATH_OR_NAME,
            relPath,
            "Configured extra deny term detected",
            { line: lineNo, sample: maskSample(term) }
          );
        }
      }
    }

    // 2. Non-example *.ts.net domains
    const tsNetRe = /\b([a-z0-9-]+(?:\.[a-z0-9-]+)*\.ts\.net)\b/gi;
    for (const match of line.matchAll(tsNetRe)) {
      const domain = match[1];
      if (!isAllowedTsNetDomain(domain)) {
        addViolation(
          violations,
          OSS_CHECK_RULES.NON_EXAMPLE_TS_NET_DOMAIN,
          relPath,
          `Non-example Tailscale domain detected: ${domain}`,
          { line: lineNo, sample: domain }
        );
      }
    }

    // 3. Personal email addresses
    const emailRe = /\b([A-Za-z0-9._%+-]+)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g;
    for (const match of line.matchAll(emailRe)) {
      const domain = match[2];
      if (!isAllowedEmailDomain(domain)) {
        addViolation(
          violations,
          OSS_CHECK_RULES.PERSONAL_EMAIL,
          relPath,
          `Non-example email address detected (@${domain})`,
          { line: lineNo, sample: maskSample(match[0]) }
        );
      }
    }

    // 4. Credentials, private keys, and realistic cookies
    for (const rule of CREDENTIAL_RULES) {
      for (const match of line.matchAll(rule.regex)) {
        const matchedText = match[0];
        if (isTestFile && SYNTHETIC_TEST_SECRET_RE.test(matchedText)) {
          continue;
        }
        addViolation(
          violations,
          OSS_CHECK_RULES.CREDENTIAL_PATTERN,
          relPath,
          `Potential ${rule.label} detected`,
          { line: lineNo, sample: maskSample(matchedText) }
        );
      }
    }
  }
}

/**
 * Shared lightweight JS/TS lexical walker that tracks string literals, escapes,
 * and line/block comments without external parser dependencies.
 * Calls `onChar(ch, index, inString)` for every non-comment character; returning
 * `false` stops scanning early.
 */
function scanJsCode(source, startIndex, onChar) {
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;

  for (let i = startIndex; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        if (onChar("\n", i, false) === false) return;
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }

    if (inSingle || inDouble || inTemplate) {
      if (onChar(ch, i, true) === false) return;
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (inSingle && ch === "'") inSingle = false;
      else if (inDouble && ch === '"') inDouble = false;
      else if (inTemplate && ch === "`") inTemplate = false;
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      if (onChar(ch, i, true) === false) return;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      if (onChar(ch, i, true) === false) return;
      continue;
    }
    if (ch === "`") {
      inTemplate = true;
      if (onChar(ch, i, true) === false) return;
      continue;
    }

    if (onChar(ch, i, false) === false) return;
  }
}

function extractBalancedBlock(source, markerRegex, openChar, closeChar) {
  const match = markerRegex.exec(source);
  if (!match) return null;
  const openIdx = source.indexOf(openChar, match.index + match[0].length - 1);
  if (openIdx === -1) return null;

  let depth = 0;
  let endIdx = -1;
  scanJsCode(source, openIdx, (ch, i, inString) => {
    if (inString) return true;
    if (ch === openChar) {
      depth += 1;
    } else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) {
        endIdx = i;
        return false;
      }
    }
    return true;
  });

  return endIdx === -1 ? null : source.slice(openIdx + 1, endIdx);
}

function splitTopLevelCommas(block) {
  const segments = [];
  let current = "";
  let depth = 0;

  scanJsCode(block, 0, (ch, _i, inString) => {
    if (!inString) {
      if (ch === "{" || ch === "[" || ch === "(") {
        depth += 1;
      } else if (ch === "}" || ch === "]" || ch === ")") {
        depth -= 1;
      } else if (ch === "," && depth === 0) {
        segments.push(current.trim());
        current = "";
        return true;
      }
    }
    current += ch;
    return true;
  });

  if (current.trim()) {
    segments.push(current.trim());
  }
  return segments;
}

function parseTopLevelObjectEntries(block) {
  const entries = new Map();
  for (const segment of splitTopLevelCommas(block)) {
    if (!segment) continue;
    let colonIdx = -1;
    let depth = 0;
    scanJsCode(segment, 0, (ch, i, inString) => {
      if (inString) return true;
      if (ch === "{" || ch === "[" || ch === "(") depth += 1;
      else if (ch === "}" || ch === "]" || ch === ")") depth -= 1;
      else if (ch === ":" && depth === 0) {
        colonIdx = i;
        return false;
      }
      return true;
    });
    if (colonIdx === -1) continue;
    const key = segment.slice(0, colonIdx).trim().replace(/^["']|["']$/g, "");
    const valueExpr = segment.slice(colonIdx + 1).trim();
    if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) {
      entries.set(key, valueExpr);
    }
  }
  return entries;
}

function tryParseLiteral(expr, resolvedConstants = new Map()) {
  const trimmed = expr.replace(/\s+as\s+const\s*$/, "").trim();
  if (trimmed === "true") return { known: true, value: true };
  if (trimmed === "false") return { known: true, value: false };
  if (trimmed === "null") return { known: true, value: null };
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return { known: true, value: Number(trimmed) };
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    try {
      const normalized = trimmed.startsWith("'")
        ? `"${trimmed.slice(1, -1).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
        : trimmed;
      return { known: true, value: JSON.parse(normalized) };
    } catch {
      return { known: false };
    }
  }
  if (trimmed === "[]") return { known: true, value: [] };
  if (trimmed === "{}") return { known: true, value: {} };

  if (resolvedConstants.has(trimmed)) {
    return { known: true, value: resolvedConstants.get(trimmed) };
  }

  // Spread of an array constant, e.g. [...RUNTIME_ENVIRONMENT_FIELD_IDS]
  const spreadMatch = /^\[\s*\.\.\.([A-Za-z_$][A-Za-z0-9_$]*)\s*\]$/.exec(trimmed);
  if (spreadMatch && resolvedConstants.has(spreadMatch[1])) {
    const target = resolvedConstants.get(spreadMatch[1]);
    if (Array.isArray(target)) {
      return { known: true, value: [...target] };
    }
  }

  // Inline array of primitive literals, e.g. ["system", "architecture"]
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1);
    const items = splitTopLevelCommas(inner);
    const values = [];
    for (const item of items) {
      const parsed = tryParseLiteral(item, resolvedConstants);
      if (!parsed.known) return { known: false };
      values.push(parsed.value);
    }
    return { known: true, value: values };
  }

  return { known: false };
}

function loadExportedConstants(filePath, names) {
  const constants = new Map();
  if (!fs.existsSync(filePath)) return constants;
  const source = fs.readFileSync(filePath, "utf8");

  for (const name of names) {
    // Check array export first (multi-line `[...] as const`)
    const arrayBlock = extractBalancedBlock(
      source,
      new RegExp(`export\\s+const\\s+${name}(?:\\s*:[^=]+)?\\s*=\\s*\\[`),
      "[",
      "]"
    );
    if (arrayBlock !== null) {
      const parsed = tryParseLiteral(`[${arrayBlock}]`);
      if (parsed.known) {
        constants.set(name, parsed.value);
        continue;
      }
    }

    // Check single-expression primitive export
    const scalarMatch = new RegExp(
      `export\\s+const\\s+${name}(?:\\s*:[^=]+)?\\s*=\\s*([^;\\r\\n]+)`
    ).exec(source);
    if (scalarMatch) {
      const parsed = tryParseLiteral(scalarMatch[1].trim());
      if (parsed.known) {
        constants.set(name, parsed.value);
      }
    }
  }

  return constants;
}

function stripJsComments(source) {
  let out = "";
  scanJsCode(source, 0, (ch) => {
    out += ch;
    return true;
  });
  return out;
}

function checkVersionConsistency(rootDir, pkg, violations) {
  const pkgVersion = typeof pkg?.version === "string" ? pkg.version.trim() : "";
  if (!SEMVER_RE.test(pkgVersion)) {
    addViolation(
      violations,
      OSS_CHECK_RULES.VERSION_CONSISTENCY,
      "package.json",
      `Invalid or missing semver version in package.json (${pkgVersion || "empty"})`
    );
  }

  const versionTsPath = path.join(rootDir, "src", "version.ts");
  if (!fs.existsSync(versionTsPath)) {
    addViolation(
      violations,
      OSS_CHECK_RULES.VERSION_CONSISTENCY,
      "src/version.ts",
      "Missing src/version.ts (expected HUB_VERSION single source of truth)"
    );
    return;
  }

  const versionTs = stripJsComments(fs.readFileSync(versionTsPath, "utf8"));
  const match = /export\s+const\s+HUB_VERSION(?:\s*:\s*string)?\s*=\s*["']([^"']+)["']/.exec(
    versionTs
  );
  if (!match) {
    addViolation(
      violations,
      OSS_CHECK_RULES.VERSION_CONSISTENCY,
      "src/version.ts",
      "Could not parse HUB_VERSION constant in src/version.ts"
    );
    return;
  }

  const hubVersion = match[1].trim();
  if (!SEMVER_RE.test(hubVersion)) {
    addViolation(
      violations,
      OSS_CHECK_RULES.VERSION_CONSISTENCY,
      "src/version.ts",
      `Invalid semver HUB_VERSION in src/version.ts (${hubVersion})`
    );
  } else if (pkgVersion && hubVersion !== pkgVersion) {
    addViolation(
      violations,
      OSS_CHECK_RULES.VERSION_CONSISTENCY,
      "src/version.ts",
      `Version mismatch: package.json has "${pkgVersion}" but src/version.ts has "${hubVersion}"`
    );
  }

  for (const relConsumer of HUB_VERSION_CONSUMERS) {
    const consumerPath = path.join(rootDir, relConsumer);
    if (!fs.existsSync(consumerPath)) continue;
    const stripped = stripJsComments(fs.readFileSync(consumerPath, "utf8"));
    const importsHubVersion =
      /import\s*\{[^}]*\bHUB_VERSION\b[^}]*\}\s*from\s*["'][^"']*version(?:\.js|\.ts)?["']/.test(
        stripped
      );
    if (!importsHubVersion) {
      addViolation(
        violations,
        OSS_CHECK_RULES.VERSION_CONSISTENCY,
        relConsumer,
        `${relConsumer} must import HUB_VERSION from version.ts instead of hardcoding a version`
      );
    }
    const hardcodedServerVersion =
      /new\s+McpServer\s*\(\s*\{[\s\S]*?\bversion\s*:\s*["']\d+\.\d+\.\d+/.test(stripped);
    if (hardcodedServerVersion) {
      addViolation(
        violations,
        OSS_CHECK_RULES.VERSION_CONSISTENCY,
        relConsumer,
        `${relConsumer} hardcodes a literal semver string in McpServer instead of using HUB_VERSION`
      );
    }
  }
}

function checkExampleConfigAlignment(rootDir, violations) {
  const examplePath = path.join(rootDir, "config.example.json");
  const userConfigPath = path.join(rootDir, "src", "core", "user-config.ts");

  if (!fs.existsSync(examplePath)) {
    addViolation(
      violations,
      OSS_CHECK_RULES.EXAMPLE_CONFIG_ALIGNMENT,
      "config.example.json",
      "Missing config.example.json"
    );
    return;
  }
  if (!fs.existsSync(userConfigPath)) {
    addViolation(
      violations,
      OSS_CHECK_RULES.EXAMPLE_CONFIG_ALIGNMENT,
      "src/core/user-config.ts",
      "Missing src/core/user-config.ts"
    );
    return;
  }

  let exampleConfig;
  try {
    exampleConfig = JSON.parse(fs.readFileSync(examplePath, "utf8"));
  } catch (err) {
    addViolation(
      violations,
      OSS_CHECK_RULES.EXAMPLE_CONFIG_ALIGNMENT,
      "config.example.json",
      `Invalid JSON in config.example.json: ${err instanceof Error ? err.message : String(err)}`
    );
    return;
  }

  if (!exampleConfig || typeof exampleConfig !== "object" || Array.isArray(exampleConfig)) {
    addViolation(
      violations,
      OSS_CHECK_RULES.EXAMPLE_CONFIG_ALIGNMENT,
      "config.example.json",
      "config.example.json must contain a JSON object"
    );
    return;
  }

  const userConfigSrc = fs.readFileSync(userConfigPath, "utf8");
  const block = extractBalancedBlock(
    userConfigSrc,
    /export\s+const\s+DEFAULT_USER_CONFIG(?:\s*:\s*[A-Za-z0-9_<>,\s|]+)?\s*=\s*\{/,
    "{",
    "}"
  );
  if (block === null) {
    addViolation(
      violations,
      OSS_CHECK_RULES.EXAMPLE_CONFIG_ALIGNMENT,
      "src/core/user-config.ts",
      "Could not locate DEFAULT_USER_CONFIG object literal in src/core/user-config.ts"
    );
    return;
  }

  // Resolve imported default constants so config.example.json value drift is detected even for constant refs
  const resolvedConstants = new Map([
    ...loadExportedConstants(path.join(rootDir, "src", "config.ts"), [
      "DEFAULT_HOST",
      "DEFAULT_PORT",
    ]),
    ...loadExportedConstants(path.join(rootDir, "src", "core", "runtime-environment.ts"), [
      "RUNTIME_ENVIRONMENT_FIELD_IDS",
    ]),
    ...loadExportedConstants(path.join(rootDir, "src", "core", "i18n.ts"), [
      "DEFAULT_LOCALE_PREFERENCE",
    ]),
  ]);

  const defaultEntries = parseTopLevelObjectEntries(block);
  const exampleKeys = new Set(Object.keys(exampleConfig));

  for (const [key, expr] of defaultEntries.entries()) {
    if (!exampleKeys.has(key)) {
      addViolation(
        violations,
        OSS_CHECK_RULES.EXAMPLE_CONFIG_ALIGNMENT,
        "config.example.json",
        `Missing key "${key}" present in DEFAULT_USER_CONFIG`
      );
      continue;
    }
    const literal = tryParseLiteral(expr, resolvedConstants);
    if (literal.known && JSON.stringify(exampleConfig[key]) !== JSON.stringify(literal.value)) {
      addViolation(
        violations,
        OSS_CHECK_RULES.EXAMPLE_CONFIG_ALIGNMENT,
        "config.example.json",
        `Default mismatch for "${key}": expected ${JSON.stringify(literal.value)}, got ${JSON.stringify(exampleConfig[key])}`
      );
    }
  }

  for (const key of exampleKeys) {
    if (!defaultEntries.has(key)) {
      addViolation(
        violations,
        OSS_CHECK_RULES.EXAMPLE_CONFIG_ALIGNMENT,
        "config.example.json",
        `Unknown extra key "${key}" not present in DEFAULT_USER_CONFIG`
      );
    }
  }

  if (typeof exampleConfig.host === "string" && !LOOPBACK_HOSTS.has(exampleConfig.host)) {
    addViolation(
      violations,
      OSS_CHECK_RULES.EXAMPLE_CONFIG_ALIGNMENT,
      "config.example.json",
      `config.example.json host must be a loopback address, got "${exampleConfig.host}"`
    );
  }
  if (typeof exampleConfig.customPublicUrl === "string" && exampleConfig.customPublicUrl !== "") {
    addViolation(
      violations,
      OSS_CHECK_RULES.EXAMPLE_CONFIG_ALIGNMENT,
      "config.example.json",
      "config.example.json customPublicUrl must be empty by default"
    );
  }
}

function checkFloatingDependencies(rootDir, pkg, violations) {
  const sections = [
    "dependencies",
    "devDependencies",
    "optionalDependencies",
    "peerDependencies",
  ];

  for (const section of sections) {
    const deps = pkg?.[section];
    if (!deps || typeof deps !== "object") continue;
    for (const [name, rawSpec] of Object.entries(deps)) {
      if (isFloatingDepSpec(rawSpec)) {
        addViolation(
          violations,
          OSS_CHECK_RULES.FLOATING_DEPENDENCY,
          "package.json",
          `Floating dependency specifier "${rawSpec}" for "${name}" in ${section}`
        );
      }
    }
  }

  const lockPath = path.join(rootDir, "pnpm-lock.yaml");
  if (fs.existsSync(lockPath)) {
    const lockLines = fs.readFileSync(lockPath, "utf8").split(/\r?\n/);
    for (let idx = 0; idx < lockLines.length; idx += 1) {
      const line = lockLines[idx];
      const match = /^\s*specifier:\s*(?:['"]([^'"]*)['"]|([^\s#]*))\s*$/i.exec(line);
      if (match) {
        const specValue = match[1] !== undefined ? match[1] : (match[2] ?? "");
        if (isFloatingDepSpec(specValue)) {
          addViolation(
            violations,
            OSS_CHECK_RULES.FLOATING_DEPENDENCY,
            "pnpm-lock.yaml",
            `Floating lockfile specifier "${specValue}" detected in pnpm-lock.yaml`,
            { line: idx + 1 }
          );
        }
      }
    }
  }
}

export function checkOssReadiness(options = {}) {
  const rootDir = path.resolve(options.rootDir ?? process.cwd());
  const strict = Boolean(options.strict);
  const envExtra = (process.env.OSS_CHECK_DENY_TERMS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const extraDenyTerms = [
    ...envExtra,
    ...(Array.isArray(options.extraDenyTerms)
      ? options.extraDenyTerms.map((s) => s.trim()).filter(Boolean)
      : []),
  ];

  const violations = [];
  let scannedFiles = 0;
  const visitedDirs = new Set();

  function inspectFile(fullPath, relPath, baseName) {
    const ext = path.extname(baseName).toLowerCase();

    if (isForbiddenStateFileName(baseName)) {
      addViolation(
        violations,
        OSS_CHECK_RULES.FORBIDDEN_STATE_FILE,
        relPath,
        `Forbidden runtime state or environment file present in repository tree: ${baseName}`
      );
      return;
    }

    if (BACKUP_EXTS.has(ext)) {
      if (strict) {
        addViolation(
          violations,
          OSS_CHECK_RULES.FORBIDDEN_PUBLIC_ARTIFACT,
          relPath,
          `Backup file must not be present in strict/public mode: ${baseName}`
        );
      }
      return;
    }

    if (BINARY_EXTS.has(ext) || LOCKFILES.has(baseName.toLowerCase())) {
      return;
    }

    const buf = fs.readFileSync(fullPath);
    if (isBinaryBuffer(buf)) return;

    scannedFiles += 1;
    const text = buf.toString("utf8");
    scanTextLines(relPath, text, extraDenyTerms, violations);
  }

  function walk(dir) {
    let realDir;
    try {
      realDir = fs.realpathSync(dir);
    } catch {
      return;
    }
    if (visitedDirs.has(realDir)) return;
    visitedDirs.add(realDir);

    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relPath = toPosixRel(rootDir, fullPath);

      if (entry.isDirectory()) {
        if (BUILD_AND_VCS_EXCLUDED_DIRS.has(entry.name)) continue;
        if (LOCAL_PRIVATE_DIRS.has(entry.name)) {
          if (strict) {
            addViolation(
              violations,
              OSS_CHECK_RULES.FORBIDDEN_PUBLIC_ARTIFACT,
              relPath,
              `Private local governance or agent directory must not exist in strict/public mode: ${entry.name}`
            );
          }
          continue;
        }
        walk(fullPath);
        continue;
      }

      if (entry.isFile()) {
        inspectFile(fullPath, relPath, entry.name);
        continue;
      }

      if (entry.isSymbolicLink()) {
        if (isForbiddenStateFileName(entry.name)) {
          addViolation(
            violations,
            OSS_CHECK_RULES.FORBIDDEN_STATE_FILE,
            relPath,
            `Symlink named as forbidden runtime state file: ${entry.name}`
          );
          continue;
        }
        let stat;
        try {
          stat = fs.statSync(fullPath);
        } catch {
          if (strict) {
            addViolation(
              violations,
              OSS_CHECK_RULES.FORBIDDEN_PUBLIC_ARTIFACT,
              relPath,
              `Dangling symlink present in strict/public mode: ${entry.name}`
            );
          }
          continue;
        }
        if (stat.isDirectory()) {
          if (BUILD_AND_VCS_EXCLUDED_DIRS.has(entry.name)) continue;
          if (LOCAL_PRIVATE_DIRS.has(entry.name)) {
            if (strict) {
              addViolation(
                violations,
                OSS_CHECK_RULES.FORBIDDEN_PUBLIC_ARTIFACT,
                relPath,
                `Symlinked private directory must not exist in strict/public mode: ${entry.name}`
              );
            }
            continue;
          }
          walk(fullPath);
        } else if (stat.isFile()) {
          let targetName = entry.name;
          try {
            targetName = path.basename(fs.realpathSync(fullPath));
          } catch {
            // Keep link name if realpath fails
          }
          if (isForbiddenStateFileName(targetName)) {
            addViolation(
              violations,
              OSS_CHECK_RULES.FORBIDDEN_STATE_FILE,
              relPath,
              `Symlink points to forbidden runtime state file: ${targetName}`
            );
            continue;
          }
          inspectFile(fullPath, relPath, entry.name);
        }
      }
    }
  }

  walk(rootDir);

  const pkgPath = path.join(rootDir, "package.json");
  let pkg = null;
  if (!fs.existsSync(pkgPath)) {
    addViolation(violations, OSS_CHECK_RULES.VERSION_CONSISTENCY, "package.json", "Missing package.json");
  } else {
    try {
      pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    } catch (err) {
      addViolation(
        violations,
        OSS_CHECK_RULES.VERSION_CONSISTENCY,
        "package.json",
        `Invalid JSON in package.json: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  if (pkg) {
    checkVersionConsistency(rootDir, pkg, violations);
    checkFloatingDependencies(rootDir, pkg, violations);
  }
  checkExampleConfigAlignment(rootDir, violations);

  return {
    ok: violations.length === 0,
    rootDir,
    strict,
    scannedFiles,
    violations,
  };
}

function parseCliArgs(argv) {
  let rootDir = process.cwd();
  let json = false;
  let strict = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      json = true;
    } else if (arg === "--strict") {
      strict = true;
    } else if (arg === "--root") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("--root requires a directory path");
      }
      rootDir = next;
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node scripts/check-oss-readiness.mjs [--root <dir>] [--strict] [--json]");
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { rootDir, json, strict };
}

function runCli() {
  try {
    const { rootDir, json, strict } = parseCliArgs(process.argv.slice(2));
    const result = checkOssReadiness({ rootDir, strict });

    if (json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (result.ok) {
      console.log(
        `OSS readiness check passed (${result.scannedFiles} files scanned, 0 violations${strict ? ", strict mode" : ""}).`
      );
    } else {
      console.error(
        `OSS readiness check failed (${result.violations.length} violation(s) across ${result.scannedFiles} scanned files${strict ? ", strict mode" : ""}):`
      );
      for (const v of result.violations) {
        const loc = v.line ? `${v.file}:${v.line}` : v.file;
        const sample = v.sample ? ` [${v.sample}]` : "";
        console.error(`  - [${v.rule}] ${loc}: ${v.message}${sample}`);
      }
    }
    process.exit(result.ok ? 0 : 1);
  } catch (err) {
    console.error(`OSS readiness check error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli();
}
