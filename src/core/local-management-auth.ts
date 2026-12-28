import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "../config.js";

/** 本机管理入口能力集合：环境摘要、模块正文、最终上下文正文、脱敏活动相互独立。 */
export const MANAGEMENT_CAPABILITIES = [
  "environment:read",
  "modules:read",
  "context:read",
  "activities:read",
  "drafts:propose",
] as const;

export type ManagementCapability = (typeof MANAGEMENT_CAPABILITIES)[number];

export interface ManagementIdentity {
  tokenId: string;
  label: string;
  capabilities: ManagementCapability[];
  /** null = 全部已登记项目（动态）；数组 = 仅限这些项目 ID。 */
  allowedProjectIds: string[] | null;
  includeGlobalActivities: boolean;
}

interface PersistedManagementToken {
  id: string;
  label: string;
  /** 明文令牌的 SHA-256 十六进制；文件永不保存明文。 */
  tokenHash: string;
  capabilities: ManagementCapability[];
  allowedProjectIds: string[] | null;
  includeGlobalActivities: boolean;
  createdAt: number;
  expiresAt: number;
  revokedAt: number | null;
  lastUsedAt: number | null;
}

export interface ManagementTokenSummary {
  id: string;
  label: string;
  capabilities: ManagementCapability[];
  allowedProjectIds: string[] | null;
  includeGlobalActivities: boolean;
  createdAt: number;
  expiresAt: number;
  revokedAt: number | null;
  lastUsedAt: number | null;
  state: "active" | "expired" | "revoked";
  remainingMs: number;
}

export interface CreateManagementTokenInput {
  label: string;
  capabilities: readonly string[];
  allowedProjectIds?: string[] | null;
  includeGlobalActivities?: boolean;
  ttlMinutes?: number;
}

export type AuthenticateManagementResult =
  | { ok: true; identity: ManagementIdentity }
  | { ok: false; reason: "missing" | "invalid" | "revoked" | "expired" };

interface PersistedManagementAuthFile {
  version: 1;
  tokens: PersistedManagementToken[];
}

const MANAGEMENT_TOKEN_PREFIX = "gwm_local_";
const MIN_TTL_MINUTES = 5;
const MAX_TTL_MINUTES = 90 * 24 * 60;
const DEFAULT_TTL_MINUTES = 7 * 24 * 60;

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function isCapability(value: unknown): value is ManagementCapability {
  return typeof value === "string" && (MANAGEMENT_CAPABILITIES as readonly string[]).includes(value);
}

export function validateManagementCapabilities(raw: readonly unknown[]): ManagementCapability[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error("管理令牌至少授予一项能力");
  }
  const result: ManagementCapability[] = [];
  for (const item of raw) {
    if (!isCapability(item)) {
      throw new Error(`未知的管理能力：${String(item)}`);
    }
    if (!result.includes(item)) result.push(item);
  }
  return result;
}

/**
 * 本机管理令牌存储（与 OAuth AuthStore 和桌面 adminToken 完全分离）：
 * - 只持久化 SHA-256 哈希，文件 mode 0600；
 * - 每次 authenticate 实时检查 revokedAt、expiresAt 与管理身份范围（不缓存会话身份）；
 * - 明文令牌只在 createToken 返回值中出现一次。
 */
export class LocalManagementAuthStore {
  private readonly filePath: string;
  private readonly hasProject: (id: string) => boolean;
  private readonly now: () => number;
  private readonly tokens = new Map<string, PersistedManagementToken>();
  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: {
    stateDir: string;
    hasProject?: (id: string) => boolean;
    now?: () => number;
  }) {
    this.filePath = path.join(options.stateDir, "management-auth.json");
    this.hasProject = options.hasProject ?? (() => true);
    this.now = options.now ?? Date.now;
    this.load();
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as Partial<PersistedManagementAuthFile>;
      if (parsed.version !== 1 || !Array.isArray(parsed.tokens)) return;
      for (const item of parsed.tokens) {
        if (!item || typeof item !== "object") continue;
        if (
          typeof item.id !== "string" ||
          typeof item.label !== "string" ||
          typeof item.tokenHash !== "string" ||
          !/^[0-9a-f]{64}$/.test(item.tokenHash) ||
          !Array.isArray(item.capabilities) ||
          typeof item.createdAt !== "number" ||
          typeof item.expiresAt !== "number"
        ) {
          continue;
        }
        let capabilities: ManagementCapability[];
        try {
          capabilities = validateManagementCapabilities(item.capabilities);
        } catch {
          continue;
        }
        if (
          item.allowedProjectIds !== null &&
          (!Array.isArray(item.allowedProjectIds) || !item.allowedProjectIds.every((x) => typeof x === "string"))
        ) {
          continue;
        }
        const token: PersistedManagementToken = {
          id: item.id,
          label: item.label,
          tokenHash: item.tokenHash,
          capabilities,
          allowedProjectIds: item.allowedProjectIds ? [...new Set(item.allowedProjectIds)] : null,
          includeGlobalActivities: Boolean(item.includeGlobalActivities),
          createdAt: item.createdAt,
          expiresAt: item.expiresAt,
          revokedAt: typeof item.revokedAt === "number" ? item.revokedAt : null,
          lastUsedAt: typeof item.lastUsedAt === "number" ? item.lastUsedAt : null,
        };
        if (!this.tokens.has(token.tokenHash)) this.tokens.set(token.tokenHash, token);
      }
    } catch {
      // 损坏的管理令牌文件不阻断中枢启动，也不放行任何令牌。
      this.tokens.clear();
    }
  }

  private save(): void {
    const payload: PersistedManagementAuthFile = {
      version: 1,
      tokens: [...this.tokens.values()].map((t) => ({
        ...t,
        capabilities: [...t.capabilities],
        allowedProjectIds: t.allowedProjectIds ? [...t.allowedProjectIds] : null,
      })),
    };
    writeFileAtomic(this.filePath, JSON.stringify(payload, null, 2));
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      try {
        this.save();
      } catch {
        // lastUsedAt 刷新失败不影响鉴权判定
      }
    }, 500);
    this.saveTimer.unref?.();
  }

  flush(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
      try {
        this.save();
      } catch {
        // 刷新时间写盘失败不影响退出
      }
    }
  }

  createToken(input: CreateManagementTokenInput): { token: string; summary: ManagementTokenSummary } {
    if (!input || typeof input !== "object") throw new Error("管理令牌参数无效");
    if (typeof input.label !== "string" || !input.label.trim() || [...input.label.trim()].length > 80) {
      throw new Error("管理令牌名称必须是 1 到 80 个字符的非空文本");
    }
    const capabilities = validateManagementCapabilities(input.capabilities);
    const rawAllowed = input.allowedProjectIds === undefined ? null : input.allowedProjectIds;
    let allowedProjectIds: string[] | null = null;
    if (rawAllowed !== null) {
      if (!Array.isArray(rawAllowed) || rawAllowed.length === 0) {
        throw new Error("指定项目范围时至少选择一个已登记项目，或传 null 表示全部已登记项目");
      }
      const unique = [...new Set(rawAllowed)];
      for (const pid of unique) {
        if (typeof pid !== "string" || !pid.trim() || !this.hasProject(pid)) {
          throw new Error("管理令牌授权的指定项目必须全部是已存在的已登记项目 ID");
        }
      }
      allowedProjectIds = unique;
    }
    if (input.includeGlobalActivities !== undefined && typeof input.includeGlobalActivities !== "boolean") {
      throw new Error("includeGlobalActivities 必须是布尔值");
    }
    const ttlMinutes = input.ttlMinutes === undefined ? DEFAULT_TTL_MINUTES : input.ttlMinutes;
    if (
      typeof ttlMinutes !== "number" ||
      !Number.isInteger(ttlMinutes) ||
      ttlMinutes < MIN_TTL_MINUTES ||
      ttlMinutes > MAX_TTL_MINUTES
    ) {
      throw new Error(`令牌有效期必须在 ${MIN_TTL_MINUTES} 到 ${MAX_TTL_MINUTES} 分钟之间`);
    }

    const token = `${MANAGEMENT_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
    const now = this.now();
    const record: PersistedManagementToken = {
      id: `mt_${randomBytes(6).toString("hex")}`,
      label: input.label.trim(),
      tokenHash: sha256Hex(token),
      capabilities,
      allowedProjectIds,
      includeGlobalActivities: Boolean(input.includeGlobalActivities),
      createdAt: now,
      expiresAt: now + ttlMinutes * 60_000,
      revokedAt: null,
      lastUsedAt: null,
    };
    this.tokens.set(record.tokenHash, record);
    this.save();
    return { token, summary: this.toSummary(record) };
  }

  private toSummary(record: PersistedManagementToken): ManagementTokenSummary {
    const now = this.now();
    const state =
      record.revokedAt !== null ? "revoked" : now >= record.expiresAt ? "expired" : "active";
    return {
      id: record.id,
      label: record.label,
      capabilities: [...record.capabilities],
      allowedProjectIds: record.allowedProjectIds ? [...record.allowedProjectIds] : null,
      includeGlobalActivities: record.includeGlobalActivities,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      revokedAt: record.revokedAt,
      lastUsedAt: record.lastUsedAt,
      state,
      remainingMs: state === "active" ? Math.max(0, record.expiresAt - now) : 0,
    };
  }

  listSummaries(): ManagementTokenSummary[] {
    return [...this.tokens.values()]
      .map((t) => this.toSummary(t))
      .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
  }

  authenticate(rawToken: string | undefined | null): AuthenticateManagementResult {
    if (typeof rawToken !== "string" || !rawToken) return { ok: false, reason: "missing" };
    const record = this.tokens.get(sha256Hex(rawToken));
    if (!record) return { ok: false, reason: "invalid" };
    const now = this.now();
    if (record.revokedAt !== null) return { ok: false, reason: "revoked" };
    if (now >= record.expiresAt) return { ok: false, reason: "expired" };

    record.lastUsedAt = now;
    this.scheduleSave();
    return {
      ok: true,
      identity: {
        tokenId: record.id,
        label: record.label,
        capabilities: [...record.capabilities],
        allowedProjectIds: record.allowedProjectIds ? [...record.allowedProjectIds] : null,
        includeGlobalActivities: record.includeGlobalActivities,
      },
    };
  }

  revokeToken(id: string): ManagementTokenSummary | null {
    for (const record of this.tokens.values()) {
      if (record.id !== id) continue;
      if (record.revokedAt === null) {
        record.revokedAt = this.now();
        this.save();
      }
      return this.toSummary(record);
    }
    return null;
  }

  revokeAllTokens(): number {
    const now = this.now();
    let count = 0;
    for (const record of this.tokens.values()) {
      if (record.revokedAt === null) {
        record.revokedAt = now;
        count++;
      }
    }
    if (count > 0) this.save();
    return count;
  }
}
