import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeFileAtomic } from "../config.js";

interface ApprovalsFile {
  version: 1;
  readRoots: string[];
}

const SENSITIVE_ENTRY_NAMES = new Set([
  ".ssh",
  ".gnupg",
  ".aws",
  ".kube",
  ".azure",
  ".env",
  ".npmrc",
  ".pypirc",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
]);

const SENSITIVE_ENTRY_PREFIXES = [".env."];
const SENSITIVE_EXTS = [".pem", ".key", ".p12", ".pfx"];

/**
 * Resolve a path canonically by taking realpath of its deepest existing ancestor.
 * Prevents symlink / junction traversal from escaping containment checks.
 */
export function resolveCanonicalPath(targetPath: string): string {
  const abs = path.resolve(targetPath);
  const tail: string[] = [];
  let cursor = abs;
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    tail.unshift(path.basename(cursor));
    cursor = parent;
  }
  const base = fs.existsSync(cursor) ? fs.realpathSync(cursor) : cursor;
  return tail.length > 0 ? path.join(base, ...tail) : base;
}

/** Platform-normalized form for comparing or keying paths: case-folded on Windows and macOS. */
export function normalizePathKey(p: string): string {
  const cleaned = path.resolve(p).replace(/[\\/]+$/, "");
  if (process.platform === "win32" || process.platform === "darwin") {
    return cleaned.toLowerCase();
  }
  return cleaned;
}

export function isPathInside(candidatePath: string, rootPath: string): boolean {
  const candidate = normalizePathKey(candidatePath);
  const root = normalizePathKey(rootPath);
  if (candidate === root) return true;
  return candidate.startsWith(`${root}${path.sep}`);
}

export function isDriveOrFsRoot(canonicalPath: string): boolean {
  const parsed = path.parse(canonicalPath);
  return normalizePathKey(canonicalPath) === normalizePathKey(parsed.root);
}

export function isSensitiveEntryName(name: string): boolean {
  const lower = name.toLowerCase();
  if (lower === ".env.example" || lower === ".env.sample" || lower === ".env.template") {
    return false;
  }
  if (SENSITIVE_ENTRY_NAMES.has(lower)) return true;
  if (SENSITIVE_ENTRY_PREFIXES.some((prefix) => lower.startsWith(prefix))) return true;
  if (SENSITIVE_EXTS.some((ext) => lower.endsWith(ext))) return true;
  return false;
}

export type RedlineReasonCode =
  | "drive_root"
  | "system_dir"
  | "credential_dir"
  | "sensitive_entry";

export interface RedlineCheck {
  blocked: boolean;
  reason?: string;
  /** Stable category for UI localization; `reason` keeps the Chinese CLI/MCP text. */
  code?: RedlineReasonCode;
  /** Path matched by the rule, interpolated into localized messages. */
  detail?: string;
}

/**
 * Check hard built-in redlines that must never be accessed or remembered as roots.
 */
export function checkRedlinePath(canonicalPath: string): RedlineCheck {
  if (isDriveOrFsRoot(canonicalPath)) {
    return {
      blocked: true,
      code: "drive_root",
      detail: canonicalPath,
      reason: "禁止直接访问或授权磁盘根目录，请指定具体的项目或子目录。",
    };
  }

  const systemRoots =
    process.platform === "win32"
      ? [
          process.env.WINDIR ?? "C:\\Windows",
          process.env.ProgramFiles ?? "C:\\Program Files",
          process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)",
          process.env.ProgramData ?? "C:\\ProgramData",
        ]
      : ["/System", "/usr", "/bin", "/sbin", "/etc", "/var/root"];

  for (const sysRoot of systemRoots) {
    if (sysRoot && isPathInside(canonicalPath, sysRoot)) {
      return {
        blocked: true,
        code: "system_dir",
        detail: canonicalPath,
        reason: `系统受保护目录不可访问：${canonicalPath}`,
      };
    }
  }

  const home = os.homedir();
  const homeRedlines = [
    path.join(home, ".ssh"),
    path.join(home, ".gnupg"),
    path.join(home, ".aws"),
    path.join(home, ".kube"),
    path.join(home, ".azure"),
    path.join(home, "AppData", "Local", "Google", "Chrome", "User Data"),
  ];
  for (const redline of homeRedlines) {
    if (isPathInside(canonicalPath, redline)) {
      return {
        blocked: true,
        code: "credential_dir",
        detail: canonicalPath,
        reason: `敏感凭据目录受内置红线保护：${canonicalPath}`,
      };
    }
  }

  const segments = canonicalPath.split(/[\\/]+/).filter(Boolean);
  if (segments.some((seg) => isSensitiveEntryName(seg))) {
    return {
      blocked: true,
      code: "sensitive_entry",
      detail: canonicalPath,
      reason: `敏感文件或目录受内置红线保护：${canonicalPath}`,
    };
  }

  return { blocked: false };
}

export class ApprovalStore {
  private readonly filePath: string;
  private readonly sessionReadRoots = new Set<string>();
  private persistentReadRoots: string[] = [];

  constructor(stateDir: string) {
    this.filePath = path.join(stateDir, "approvals.json");
    this.persistentReadRoots = this.load();
  }

  private load(): string[] {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, "utf8");
        const parsed = JSON.parse(raw) as Partial<ApprovalsFile>;
        if (parsed.version === 1 && Array.isArray(parsed.readRoots)) {
          return parsed.readRoots.filter((r): r is string => typeof r === "string");
        }
      }
    } catch {
      // Fallback to empty list on corrupt file.
    }
    return [];
  }

  private save(): void {
    const payload: ApprovalsFile = {
      version: 1,
      readRoots: this.persistentReadRoots,
    };
    writeFileAtomic(this.filePath, JSON.stringify(payload, null, 2));
  }

  isReadApproved(canonicalPath: string): boolean {
    if (checkRedlinePath(canonicalPath).blocked) return false;
    for (const root of this.sessionReadRoots) {
      if (isPathInside(canonicalPath, root)) return true;
    }
    for (const root of this.persistentReadRoots) {
      if (isPathInside(canonicalPath, root)) return true;
    }
    return false;
  }

  grantRead(canonicalDir: string, scope: "session" | "forever"): void {
    const redline = checkRedlinePath(canonicalDir);
    if (redline.blocked) {
      throw new Error(redline.reason);
    }
    if (scope === "session") {
      this.sessionReadRoots.add(canonicalDir);
      return;
    }
    const exists = this.persistentReadRoots.some(
      (r) => normalizePathKey(r) === normalizePathKey(canonicalDir)
    );
    if (!exists) {
      this.persistentReadRoots.push(canonicalDir);
      this.save();
    }
  }

  listApprovedRoots(): { session: string[]; forever: string[] } {
    return {
      session: [...this.sessionReadRoots],
      forever: [...this.persistentReadRoots],
    };
  }

  clearAll(): void {
    this.sessionReadRoots.clear();
    this.persistentReadRoots = [];
    this.save();
  }
}
