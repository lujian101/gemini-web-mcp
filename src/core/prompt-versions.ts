import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "../config.js";
import { redactManagementText } from "./management-query.js";
import type { PromptModuleScope } from "./prompt-modules.js";

/**
 * 规范版本历史记录：append-only 持久化于 prompt-versions.json。
 * 只保存规范模块正文快照与哈希、版本号变化、操作者与脱敏说明；
 * 绝不包含目录授权、项目读写/命令策略、临时写入许可、来源路径、令牌或 Cookie。
 */
export interface PromptVersionRecord {
  versionId: string;
  sequence: number;
  action: "publish" | "rollback";
  createdAt: number;
  moduleId: string;
  moduleTitle: string;
  targetKind: "existing_module" | "new_module";
  /** 仅作展示归属记录：回滚恢复正文时绝不改动模块当前 scope/projectId。 */
  scope: PromptModuleScope;
  projectId: string | null;
  draftId: string | null;
  rollbackOfVersionId: string | null;
  actorLabel: string;
  note: string | null;
  revisionBefore: number | null;
  revisionAfter: number;
  contentBefore: string;
  contentAfter: string;
  contentHashBefore: string;
  contentHashAfter: string;
}

/** 桌面快照使用的轻量版本摘要：不带整段正文快照，正文与差异经详情 IPC 按需读取。 */
export interface PromptVersionSummary {
  versionId: string;
  sequence: number;
  action: "publish" | "rollback";
  createdAt: number;
  moduleId: string;
  moduleTitle: string;
  targetKind: "existing_module" | "new_module";
  scope: PromptModuleScope;
  projectId: string | null;
  draftId: string | null;
  rollbackOfVersionId: string | null;
  actorLabel: string;
  note: string | null;
  revisionBefore: number | null;
  revisionAfter: number;
  contentHashBefore: string;
  contentHashAfter: string;
  contentAfterChars: number;
  excerpt: string;
}

export interface AppendPromptVersionInput {
  action: "publish" | "rollback";
  moduleId: string;
  moduleTitle: string;
  targetKind: "existing_module" | "new_module";
  scope: PromptModuleScope;
  projectId: string | null;
  draftId: string | null;
  rollbackOfVersionId: string | null;
  actorLabel: string;
  note: string | null;
  revisionBefore: number | null;
  revisionAfter: number;
  contentBefore: string;
  contentAfter: string;
  contentHashBefore: string;
  contentHashAfter: string;
}

export const MAX_PROMPT_VERSION_RECORDS = 200;
const MAX_ACTOR_LABEL_CHARS = 40;
const MAX_NOTE_CHARS = 500;
const MAX_MODULE_TITLE_CHARS = 80;

export function sha256TextHex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** 桌面操作者标签归一化：去控制字符、凭据脱敏并限制长度；空值回落到固定桌面维护者标签。 */
export function sanitizeDesktopActorLabel(input?: string | null): string {
  const cleaned =
    typeof input === "string"
      ? input
          // eslint-disable-next-line no-control-regex
          .replace(/[\u0000-\u001f\u007f]+/g, " ")
          .trim()
      : "";
  const redacted = redactManagementText(cleaned).trim().slice(0, MAX_ACTOR_LABEL_CHARS);
  return redacted || "桌面维护者";
}

function clonePlain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isModuleScope(value: unknown): value is PromptModuleScope {
  return value === "global" || value === "projects" || value === "project";
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function normalizeLoadedVersion(raw: unknown): PromptVersionRecord | null {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.versionId !== "string" || !raw.versionId.startsWith("pv_") || raw.versionId.length > 80) {
    return null;
  }
  if (typeof raw.sequence !== "number" || !Number.isInteger(raw.sequence) || raw.sequence < 1) return null;
  if (raw.action !== "publish" && raw.action !== "rollback") return null;
  if (typeof raw.createdAt !== "number" || !Number.isFinite(raw.createdAt)) return null;
  if (typeof raw.moduleId !== "string" || !raw.moduleId.trim()) return null;
  if (typeof raw.moduleTitle !== "string") return null;
  if (raw.targetKind !== "existing_module" && raw.targetKind !== "new_module") return null;
  if (!isModuleScope(raw.scope)) return null;
  if (raw.projectId !== null && (typeof raw.projectId !== "string" || !raw.projectId)) return null;
  if (raw.draftId !== null && typeof raw.draftId !== "string") return null;
  if (raw.rollbackOfVersionId !== null && typeof raw.rollbackOfVersionId !== "string") return null;
  if (raw.revisionBefore !== null && (typeof raw.revisionBefore !== "number" || !Number.isInteger(raw.revisionBefore))) {
    return null;
  }
  if (typeof raw.revisionAfter !== "number" || !Number.isInteger(raw.revisionAfter) || raw.revisionAfter < 1) {
    return null;
  }
  if (typeof raw.contentBefore !== "string" || typeof raw.contentAfter !== "string") return null;
  if (!isSha256Hex(raw.contentHashBefore) || !isSha256Hex(raw.contentHashAfter)) return null;
  // 完整性核验：哈希与正文不一致视为被篡改/损坏条目，跳过且不返回异常数据。
  if (
    sha256TextHex(raw.contentBefore) !== raw.contentHashBefore ||
    sha256TextHex(raw.contentAfter) !== raw.contentHashAfter
  ) {
    return null;
  }

  return {
    versionId: raw.versionId,
    sequence: raw.sequence,
    action: raw.action,
    createdAt: raw.createdAt,
    moduleId: raw.moduleId,
    moduleTitle: raw.moduleTitle.slice(0, MAX_MODULE_TITLE_CHARS),
    targetKind: raw.targetKind,
    scope: raw.scope,
    projectId: raw.scope === "project" ? (raw.projectId as string | null) : raw.projectId,
    draftId: typeof raw.draftId === "string" ? raw.draftId.slice(0, 80) : null,
    rollbackOfVersionId:
      typeof raw.rollbackOfVersionId === "string" ? raw.rollbackOfVersionId.slice(0, 80) : null,
    actorLabel: sanitizeDesktopActorLabel(typeof raw.actorLabel === "string" ? raw.actorLabel : undefined),
    note:
      typeof raw.note === "string" && raw.note.trim()
        ? redactManagementText(raw.note.trim()).slice(0, MAX_NOTE_CHARS)
        : null,
    revisionBefore: raw.revisionBefore as number | null,
    revisionAfter: raw.revisionAfter,
    contentBefore: raw.contentBefore,
    contentAfter: raw.contentAfter,
    contentHashBefore: raw.contentHashBefore,
    contentHashAfter: raw.contentHashAfter,
  };
}

function toSummary(record: PromptVersionRecord): PromptVersionSummary {
  const flat = record.contentAfter.replace(/\s+/g, " ").trim();
  return {
    versionId: record.versionId,
    sequence: record.sequence,
    action: record.action,
    createdAt: record.createdAt,
    moduleId: record.moduleId,
    moduleTitle: record.moduleTitle,
    targetKind: record.targetKind,
    scope: record.scope,
    projectId: record.projectId,
    draftId: record.draftId,
    rollbackOfVersionId: record.rollbackOfVersionId,
    actorLabel: record.actorLabel,
    note: record.note,
    revisionBefore: record.revisionBefore,
    revisionAfter: record.revisionAfter,
    contentHashBefore: record.contentHashBefore,
    contentHashAfter: record.contentHashAfter,
    contentAfterChars: [...record.contentAfter].length,
    excerpt: flat.length > 120 ? `${flat.slice(0, 120)}…` : flat,
  };
}

/**
 * 规范版本历史存储：保存于状态目录 prompt-versions.json（version: 1，原子写入 mode 0600）。
 * 每次成功发布或回滚追加一条记录，从不因回滚删除旧发布记录；历史上限 200 条，超限时仅淘汰
 * 最早条目，持久化单调递增计数器 nextSequence 永不回退（补偿回滚未提交事务除外）。
 */
export class PromptVersionStore {
  private readonly filePath: string;
  private readonly now: () => number;
  private records: PromptVersionRecord[] = [];
  private nextSequence = 1;

  constructor(deps: { stateDir: string; now?: () => number }) {
    this.filePath = path.join(deps.stateDir, "prompt-versions.json");
    this.now = deps.now ?? Date.now;
    this.load();
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as {
        version?: unknown;
        nextSequence?: unknown;
        versions?: unknown;
      };
      if (parsed.version !== 1 || !Array.isArray(parsed.versions)) return;
      const seenIds = new Set<string>();
      const seenSeqs = new Set<number>();
      const loaded: PromptVersionRecord[] = [];
      for (const raw of parsed.versions) {
        const normalized = normalizeLoadedVersion(raw);
        if (!normalized) continue;
        if (seenIds.has(normalized.versionId) || seenSeqs.has(normalized.sequence)) continue;
        seenIds.add(normalized.versionId);
        seenSeqs.add(normalized.sequence);
        loaded.push(normalized);
      }
      loaded.sort((a, b) => a.sequence - b.sequence);
      this.records = loaded.slice(-MAX_PROMPT_VERSION_RECORDS);
      const maxSeq = this.records.reduce((m, r) => Math.max(m, r.sequence), 0);
      const persistedNext =
        typeof parsed.nextSequence === "number" && Number.isInteger(parsed.nextSequence) && parsed.nextSequence >= 1
          ? parsed.nextSequence
          : 1;
      this.nextSequence = Math.max(persistedNext, maxSeq + 1, 1);
    } catch {
      this.records = [];
      this.nextSequence = 1;
    }
  }

  private save(): void {
    const payload = {
      version: 1,
      nextSequence: this.nextSequence,
      versions: this.records.map((r) => clonePlain(r)),
    };
    writeFileAtomic(this.filePath, JSON.stringify(payload, null, 2));
  }

  /** 按时间/序号倒序返回轻量版本摘要，可按模块 ID 筛选。 */
  listSummaries(moduleId?: string): PromptVersionSummary[] {
    return [...this.records]
      .filter((r) => (moduleId ? r.moduleId === moduleId : true))
      .sort((a, b) => b.sequence - a.sequence)
      .map(toSummary);
  }

  getRecord(versionId: string): PromptVersionRecord | undefined {
    const found = this.records.find((r) => r.versionId === versionId);
    return found ? clonePlain(found) : undefined;
  }

  /**
   * 追加一条版本记录并落盘。只由桌面发布/回滚事务调用：
   * 若写盘抛错，调用方必须使用 captureSnapshot / restoreSnapshot 补偿恢复内存与落盘。
   */
  appendVersion(input: AppendPromptVersionInput): PromptVersionRecord {
    if (sha256TextHex(input.contentBefore) !== input.contentHashBefore) {
      throw new Error("发布/回滚前正文哈希校验不一致，拒绝写入版本历史");
    }
    if (sha256TextHex(input.contentAfter) !== input.contentHashAfter) {
      throw new Error("发布/回滚后正文哈希校验不一致，拒绝写入版本历史");
    }
    const record: PromptVersionRecord = {
      versionId: `pv_${randomBytes(10).toString("hex")}`,
      sequence: this.nextSequence,
      action: input.action,
      createdAt: this.now(),
      moduleId: input.moduleId,
      moduleTitle: input.moduleTitle.slice(0, MAX_MODULE_TITLE_CHARS),
      targetKind: input.targetKind,
      scope: input.scope,
      projectId: input.projectId,
      draftId: input.draftId,
      rollbackOfVersionId: input.rollbackOfVersionId,
      actorLabel: sanitizeDesktopActorLabel(input.actorLabel),
      note:
        typeof input.note === "string" && input.note.trim()
          ? redactManagementText(input.note.trim()).slice(0, MAX_NOTE_CHARS)
          : null,
      revisionBefore: input.revisionBefore,
      revisionAfter: input.revisionAfter,
      contentBefore: input.contentBefore,
      contentAfter: input.contentAfter,
      contentHashBefore: input.contentHashBefore,
      contentHashAfter: input.contentHashAfter,
    };
    this.nextSequence += 1;
    this.records.push(record);
    if (this.records.length > MAX_PROMPT_VERSION_RECORDS) {
      this.records = this.records.slice(this.records.length - MAX_PROMPT_VERSION_RECORDS);
    }
    this.save();
    return clonePlain(record);
  }

  /** 捕获版本存储事务前状态（供多文件一致性补偿恢复）。 */
  captureSnapshot(): { records: PromptVersionRecord[]; nextSequence: number } {
    return {
      records: this.records.map((r) => clonePlain(r)),
      nextSequence: this.nextSequence,
    };
  }

  /** 恢复事务前版本历史与序号计数器（先恢复内存再尝试原子落盘）。 */
  restoreSnapshot(snapshot: { records: PromptVersionRecord[]; nextSequence: number }): void {
    this.records = snapshot.records.map((r) => clonePlain(r));
    this.nextSequence = snapshot.nextSequence;
    this.save();
  }
}
