import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "../config.js";
import { ManagementQueryError } from "./management-query.js";
import { redactManagementText } from "./management-query.js";
import type { ManagementCapability, ManagementIdentity } from "./local-management-auth.js";
import {
  isPromptModuleApplicable,
  validatePromptModuleContent,
  validatePromptModuleMaxChars,
  validatePromptModuleOrder,
  validatePromptModuleTitle,
  type PromptModule,
  type PromptModuleScope,
} from "./prompt-modules.js";
import type { ActivityEntry, ProjectStore } from "./projects.js";
import { diffLines, type TextDiffResult } from "./text-diff.js";
import { sanitizeDesktopActorLabel } from "./prompt-versions.js";

export type PromptDraftStatus = "pending" | "rejected" | "published";

export type PromptDraftTarget =
  | { kind: "existing_module"; moduleId: string }
  | { kind: "new_module"; scope: "project" | "projects"; projectId: string | null };

export interface PromptDraftChanges {
  title?: string;
  content?: string;
  enabled?: boolean;
  order?: number;
  maxChars?: number | null;
}

export interface PromptDraftFieldsSnapshot {
  title: string;
  enabled: boolean;
  order: number;
  maxChars: number | null;
}

export interface PromptDraftResultingPreview extends PromptDraftFieldsSnapshot {
  content: string;
  scope: PromptModuleScope;
  projectId: string | null;
}

export interface PromptDraftFieldChange {
  field: keyof PromptDraftChanges;
  label: string;
  before: string;
  after: string;
}

export interface PromptDraftEvidenceSummary {
  id: string;
  timestamp: number;
  tool: string;
  status: string;
  execution?: string;
  summary: string;
}

export interface PromptDraftRebaseHistoryItem {
  rebasedAt: number;
  rebasedBy: string;
  previousBaseRevision: number | null;
  newBaseRevision: number | null;
  previousScopeFingerprint: string;
  newScopeFingerprint: string;
  note: string;
}

/** 持久化在 management-drafts.json 的纯 JSON 草稿记录（不含任何令牌哈希或凭据）。 */
export interface PromptDraftRecord {
  id: string;
  proposerTokenId: string;
  proposerLabel: string;
  rationale: string;
  evidenceActivityIds: string[];
  evidenceSummaries: PromptDraftEvidenceSummary[];
  target: PromptDraftTarget;
  targetLabel: string;
  targetScopeDescription: string;
  baseRevision: number | null;
  baseScopeFingerprint: string;
  baseContent: string;
  baseFields: PromptDraftFieldsSnapshot;
  proposedChanges: PromptDraftChanges;
  resultingPreview: PromptDraftResultingPreview;
  fieldChanges: PromptDraftFieldChange[];
  diff: TextDiffResult;
  status: PromptDraftStatus;
  createdAt: number;
  updatedAt: number;
  decidedAt: number | null;
  decidedBy: string | null;
  note: string | null;
  /** 桌面批准发布后实际写入的模块 ID（existing_module 为原模块，new_module 为新建出的 custom 模块）。 */
  appliedModuleId: string | null;
  /** 本次批准发布写入 prompt-versions.json 的版本记录 ID，供草稿与历史互相追溯。 */
  publishVersionId: string | null;
  rebasedAt: number | null;
  rebasedBy: string | null;
  rebaseHistory: PromptDraftRebaseHistoryItem[];
}

export interface PromptDraftFreshness {
  fresh: boolean;
  currentRevision: number | null;
  currentScopeFingerprint: string | null;
  conflictReasons: string[];
  currentContent: string | null;
  /** 当前生效正文与提议正文之间的实时差异（目标已删除时为 null）。 */
  liveDiff: TextDiffResult | null;
}

export type PromptDraftView = PromptDraftRecord & {
  freshness: PromptDraftFreshness;
};

export interface PublishDraftActor {
  /** 桌面确认者标识（固定桌面标签或经校验的维护者名，绝不来自管理令牌提议者）。 */
  actorLabel: string;
  note?: string | null;
}

export type PromptDraftRebaseResult =
  | { ok: true; draft: PromptDraftView }
  | { ok: false; code: string; error: string };

/** 重新比对基线确认区使用的纯读取预览：展示当前实时差异，不修改草稿或生效模块。 */
export interface PromptDraftRebasePreview {
  draftId: string;
  canRebase: boolean;
  reasons: string[];
  targetExists: boolean;
  scopeMatches: boolean;
  currentContent: string;
  currentRevision: number | null;
  currentFields: PromptDraftFieldsSnapshot;
  currentScopeFingerprint: string;
  proposedContent: string;
  proposedFields: PromptDraftFieldsSnapshot;
  resultingFieldChanges: PromptDraftFieldChange[];
  resultingDiff: TextDiffResult;
}

export type PromptDraftRebasePreviewResult =
  | { ok: true; preview: PromptDraftRebasePreview }
  | { ok: false; code: string; error: string };

export interface PromptDraftServiceDeps {
  stateDir: string;
  projectStore: ProjectStore;
  getVisibleActivityEntries: (identity: ManagementIdentity, ids: string[]) => ActivityEntry[];
  isEnabled: () => boolean;
  now?: () => number;
  onChanged?: () => void;
}

const MAX_PENDING_PER_PROPOSER = 20;
const MAX_TOTAL_DRAFTS = 100;
const MAX_EVIDENCE_IDS = 20;
const MAX_RATIONALE_CHARS = 2000;

const DRAFT_TOP_KEYS = new Set([
  "rationale",
  "evidenceActivityIds",
  "target",
  "changes",
  "expectedBaseRevision",
]);
const DRAFT_CHANGE_KEYS = new Set(["title", "content", "enabled", "order", "maxChars"]);
const VALID_STATUSES = new Set<PromptDraftStatus>(["pending", "rejected", "published"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string
): void {
  const unknownKeys = Object.keys(obj).filter((k) => !allowed.has(k));
  if (unknownKeys.length > 0) {
    throw new ManagementQueryError(
      400,
      "forbidden_draft_field",
      `${label}包含不允许的字段：${unknownKeys.join("、")}（只允许规范文本与展示字段，禁止修改目录权限、审批策略、探测事实、来源路径或作用范围扩权）`,
      { rejectedKeys: unknownKeys.slice(0, 20) }
    );
  }
}

function clonePlain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function shortFieldDisplay(value: unknown): string {
  if (value === null || value === undefined) return "（不限/空）";
  const text = typeof value === "string" ? value : String(value);
  return text.length > 60 ? `${text.slice(0, 60)}…` : text;
}

function computeFieldChanges(
  base: PromptDraftFieldsSnapshot & { content: string },
  next: PromptDraftResultingPreview
): PromptDraftFieldChange[] {
  const fields: Array<{ field: keyof PromptDraftChanges; label: string; b: unknown; a: unknown }> = [
    { field: "title", label: "模块名称", b: base.title, a: next.title },
    { field: "content", label: "正文", b: base.content, a: next.content },
    { field: "enabled", label: "启停状态", b: base.enabled ? "启用" : "停用", a: next.enabled ? "启用" : "停用" },
    { field: "order", label: "排序值", b: base.order, a: next.order },
    { field: "maxChars", label: "字符上限", b: base.maxChars, a: next.maxChars },
  ];
  const result: PromptDraftFieldChange[] = [];
  for (const f of fields) {
    const changed =
      f.field === "enabled"
        ? base.enabled !== next.enabled
        : f.field === "maxChars"
          ? base.maxChars !== next.maxChars
          : f.b !== f.a;
    if (changed) {
      result.push({
        field: f.field,
        label: f.label,
        before: shortFieldDisplay(f.b),
        after: shortFieldDisplay(f.a),
      });
    }
  }
  return result;
}

/**
 * 规范草稿服务：草稿独立持久化于 management-drafts.json，绝不写入 hub-state.json 或修改任何模块。
 * 管理身份仅能操作自己提议的草稿且需要 drafts:propose 能力；发布/批准不在本类对管理身份开放。
 */
export class PromptDraftService {
  private readonly filePath: string;
  private readonly now: () => number;
  private readonly records = new Map<string, PromptDraftRecord>();

  constructor(private readonly deps: PromptDraftServiceDeps) {
    this.filePath = path.join(deps.stateDir, "management-drafts.json");
    this.now = deps.now ?? Date.now;
    this.load();
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as {
        version?: unknown;
        drafts?: unknown;
      };
      if (parsed.version !== 1 || !Array.isArray(parsed.drafts)) return;
      for (const raw of parsed.drafts) {
        const normalized = this.normalizeLoadedRecord(raw);
        if (normalized) this.records.set(normalized.id, normalized);
      }
    } catch {
      this.records.clear();
    }
  }

  private normalizeLoadedRecord(raw: unknown): PromptDraftRecord | null {
    if (!isPlainObject(raw)) return null;
    if (typeof raw.id !== "string" || !raw.id.startsWith("draft_")) return null;
    if (!VALID_STATUSES.has(raw.status as PromptDraftStatus)) return null;
    if (typeof raw.proposerTokenId !== "string" || typeof raw.proposerLabel !== "string") return null;
    if (typeof raw.rationale !== "string" || !raw.rationale.trim()) return null;
    if (typeof raw.baseScopeFingerprint !== "string" || typeof raw.baseContent !== "string") return null;
    if (!isPlainObject(raw.target) || !isPlainObject(raw.proposedChanges) || !isPlainObject(raw.resultingPreview)) {
      return null;
    }
    // 严格复核持久化字段白名单与类型，防止手工篡改状态文件注入权限字段。
    try {
      assertAllowedKeys(raw.proposedChanges, DRAFT_CHANGE_KEYS, "草稿修改");
      const proposedChanges = this.validateChanges(raw.proposedChanges);
      void proposedChanges;
    } catch {
      return null;
    }
    if (typeof raw.createdAt !== "number" || typeof raw.updatedAt !== "number") return null;
    if (!Array.isArray(raw.evidenceActivityIds) || !Array.isArray(raw.evidenceSummaries)) return null;
    const record = clonePlain(raw as unknown as PromptDraftRecord);
    // 防御性复核脱敏与新增可选字段默认值，兼容 0.25.0 旧记录与手工损坏字段。
    record.rationale = redactManagementText(record.rationale).slice(0, MAX_RATIONALE_CHARS);
    record.proposerLabel = redactManagementText(record.proposerLabel).slice(0, 120);
    record.decidedBy = typeof raw.decidedBy === "string" ? sanitizeDesktopActorLabel(raw.decidedBy) : null;
    record.decidedAt = typeof raw.decidedAt === "number" && Number.isFinite(raw.decidedAt) ? raw.decidedAt : null;
    record.note =
      typeof raw.note === "string" && raw.note.trim()
        ? redactManagementText(raw.note.trim()).slice(0, 500)
        : null;
    record.appliedModuleId =
      typeof raw.appliedModuleId === "string" && raw.appliedModuleId.trim() ? raw.appliedModuleId : null;
    record.publishVersionId =
      typeof raw.publishVersionId === "string" && raw.publishVersionId.startsWith("pv_")
        ? raw.publishVersionId
        : null;
    record.rebasedAt =
      typeof raw.rebasedAt === "number" && Number.isFinite(raw.rebasedAt) ? raw.rebasedAt : null;
    record.rebasedBy =
      typeof raw.rebasedBy === "string" ? sanitizeDesktopActorLabel(raw.rebasedBy) : null;
    record.rebaseHistory = Array.isArray(raw.rebaseHistory)
      ? raw.rebaseHistory
          .filter(
            (item): item is PromptDraftRebaseHistoryItem =>
              isPlainObject(item) &&
              typeof item.rebasedAt === "number" &&
              Number.isFinite(item.rebasedAt) &&
              typeof item.rebasedBy === "string" &&
              (item.previousBaseRevision === null || typeof item.previousBaseRevision === "number") &&
              (item.newBaseRevision === null || typeof item.newBaseRevision === "number") &&
              typeof item.previousScopeFingerprint === "string" &&
              typeof item.newScopeFingerprint === "string"
          )
          .slice(-20)
          .map((item) => ({
            rebasedAt: item.rebasedAt,
            rebasedBy: sanitizeDesktopActorLabel(item.rebasedBy),
            previousBaseRevision: item.previousBaseRevision,
            newBaseRevision: item.newBaseRevision,
            previousScopeFingerprint: item.previousScopeFingerprint,
            newScopeFingerprint: item.newScopeFingerprint,
            note:
              typeof item.note === "string"
                ? redactManagementText(item.note).slice(0, 300)
                : "桌面维护者重新比对当前差异并更新基线",
          }))
      : [];
    return record;
  }

  private save(): void {
    const payload = {
      version: 1,
      drafts: [...this.records.values()].map((r) => clonePlain(r)),
    };
    writeFileAtomic(this.filePath, JSON.stringify(payload, null, 2));
  }

  private notify(): void {
    this.deps.onChanged?.();
  }

  private requireProposeCapability(identity: ManagementIdentity): void {
    if (!identity.capabilities.includes("drafts:propose" as ManagementCapability)) {
      throw new ManagementQueryError(
        403,
        "insufficient_capability",
        "该管理身份未授予提交草稿能力（drafts:propose）",
        {
          requiredCapability: "drafts:propose",
          grantedCapabilities: [...identity.capabilities],
        }
      );
    }
  }

  private assertManagementAvailable(): void {
    if (!this.deps.isEnabled()) {
      throw new ManagementQueryError(503, "management_disabled", "本机管理入口已停用");
    }
  }

  private validateChanges(raw: Record<string, unknown>): PromptDraftChanges {
    assertAllowedKeys(raw, DRAFT_CHANGE_KEYS, "changes");
    if (Object.keys(raw).length === 0) {
      throw new ManagementQueryError(400, "invalid_draft", "changes 至少需要包含一项要修改的字段");
    }
    const out: PromptDraftChanges = {};
    try {
      if (raw.title !== undefined) out.title = validatePromptModuleTitle(raw.title);
      if (raw.content !== undefined) out.content = validatePromptModuleContent(raw.content);
      if (raw.maxChars !== undefined) out.maxChars = validatePromptModuleMaxChars(raw.maxChars);
      if (raw.order !== undefined) out.order = validatePromptModuleOrder(raw.order);
      if (raw.enabled !== undefined) {
        if (typeof raw.enabled !== "boolean") throw new Error("enabled 必须是布尔值");
        out.enabled = raw.enabled;
      }
    } catch (err) {
      throw new ManagementQueryError(400, "invalid_draft", (err as Error).message);
    }
    return out;
  }

  private assertProjectScopeAllowed(identity: ManagementIdentity, projectId: string | null): void {
    if (projectId === null) {
      if (identity.allowedProjectIds !== null) {
        throw new ManagementQueryError(
          403,
          "project_out_of_scope",
          "目标作用于全部项目或全局范围，该身份仅限部分指定项目，不能提议修改"
        );
      }
      return;
    }
    if (identity.allowedProjectIds !== null && !identity.allowedProjectIds.includes(projectId)) {
      throw new ManagementQueryError(
        403,
        "project_out_of_scope",
        "目标项目不在该管理身份获准的项目范围内，拒绝提议且不返回目标项目内容"
      );
    }
  }

  private isModuleInTargetScope(
    m: PromptModule,
    targetScope: PromptModuleScope,
    targetProjectId: string | null
  ): boolean {
    if (targetScope === "global") return m.scope === "global";
    if (targetScope === "projects") return m.scope === "global" || m.scope === "projects";
    return (
      m.scope === "global" ||
      m.scope === "projects" ||
      (m.scope === "project" && m.projectId !== null && m.projectId === targetProjectId)
    );
  }

  private computeScopeFingerprint(targetScope: PromptModuleScope, targetProjectId: string | null): string {
    const relevant = this.deps.projectStore
      .listPromptModules()
      .filter((m) => this.isModuleInTargetScope(m, targetScope, targetProjectId))
      .map((m) => [m.id, m.revision, m.order, m.enabled, m.maxChars, m.scope, m.projectId])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    return createHash("sha256").update(JSON.stringify(relevant), "utf8").digest("hex");
  }

  submitDraft(identity: ManagementIdentity, rawInput: unknown): PromptDraftView {
    this.requireProposeCapability(identity);
    this.assertManagementAvailable();
    if (!isPlainObject(rawInput)) {
      throw new ManagementQueryError(400, "invalid_draft", "草稿请求体必须是 JSON 对象");
    }
    assertAllowedKeys(rawInput, DRAFT_TOP_KEYS, "草稿");

    if (typeof rawInput.rationale !== "string" || !rawInput.rationale.trim()) {
      throw new ManagementQueryError(400, "invalid_draft", "必须填写非空的修改依据 rationale");
    }
    const rawRationale = rawInput.rationale.trim();
    if ([...rawRationale].length > MAX_RATIONALE_CHARS) {
      throw new ManagementQueryError(400, "invalid_draft", `修改依据 rationale 不能超过 ${MAX_RATIONALE_CHARS} 字符`);
    }
    // 依据与备注属于审计文本：落盘前统一做凭据样式脱敏，避免管理端回显或写入版本历史时带出秘密。
    const rationale = redactManagementText(rawRationale).slice(0, MAX_RATIONALE_CHARS);

    let evidenceIds: string[] = [];
    if (rawInput.evidenceActivityIds !== undefined) {
      const rawIds = rawInput.evidenceActivityIds;
      if (
        !Array.isArray(rawIds) ||
        rawIds.length > MAX_EVIDENCE_IDS ||
        rawIds.some((x) => typeof x !== "string" || !x.trim() || x.length > 100)
      ) {
        throw new ManagementQueryError(
          400,
          "invalid_draft",
          `evidenceActivityIds 必须是最多 ${MAX_EVIDENCE_IDS} 个非空活动 ID 字符串`
        );
      }
      evidenceIds = [...new Set(rawIds as string[])];
      if (evidenceIds.length > 0 && !identity.capabilities.includes("activities:read")) {
        throw new ManagementQueryError(
          403,
          "insufficient_capability",
          "引用活动依据需要同时具备 activities:read 能力，避免通过草稿依据摘要旁路读取活动"
        );
      }
    }

    if (!isPlainObject(rawInput.target)) {
      throw new ManagementQueryError(400, "invalid_draft", "target 必须是对象");
    }
    if (!isPlainObject(rawInput.changes)) {
      throw new ManagementQueryError(400, "invalid_draft", "changes 必须是对象");
    }
    const changes = this.validateChanges(rawInput.changes);

    if (
      rawInput.expectedBaseRevision !== undefined &&
      (typeof rawInput.expectedBaseRevision !== "number" ||
        !Number.isInteger(rawInput.expectedBaseRevision) ||
        rawInput.expectedBaseRevision < 1)
    ) {
      throw new ManagementQueryError(400, "invalid_draft", "expectedBaseRevision 必须是正整数");
    }

    // 先解析目标与作用域范围（严格锁定 scope/projectId，不接受 changes 修改作用范围）。
    let target: PromptDraftTarget;
    let targetLabel: string;
    let targetScopeDescription: string;
    let baseRevision: number | null;
    let baseContent: string;
    let baseFields: PromptDraftFieldsSnapshot;
    let resultScope: PromptModuleScope;
    let resultProjectId: string | null;
    let defaultTitle: string;

    if (rawInput.target.kind === "existing_module") {
      assertAllowedKeys(rawInput.target, new Set(["kind", "moduleId"]), "target");
      if (typeof rawInput.target.moduleId !== "string" || !rawInput.target.moduleId.trim()) {
        throw new ManagementQueryError(400, "invalid_draft", "target.moduleId 必须是非空字符串");
      }
      const module = this.deps.projectStore.getPromptModule(rawInput.target.moduleId);
      if (!module) {
        throw new ManagementQueryError(404, "module_not_found", "未找到目标规范模块");
      }
      this.assertProjectScopeAllowed(identity, module.scope === "project" ? module.projectId : null);
      if (module.sourceKind === "file_reference") {
        throw new ManagementQueryError(
          400,
          "invalid_draft_target",
          "文件引用模块的正文由获批来源快照决定，草稿不能改写其正文；请在桌面来源审阅中处理，或提议修改独立副本/自定义模块"
        );
      }
      if (rawInput.expectedBaseRevision !== undefined && rawInput.expectedBaseRevision !== module.revision) {
        throw new ManagementQueryError(
          409,
          "draft_base_conflict",
          `目标模块当前版本为 ${module.revision}，与提交声明的基线版本 ${rawInput.expectedBaseRevision} 不一致，请重新读取当前模块后再提议`,
          { currentRevision: module.revision, expectedBaseRevision: rawInput.expectedBaseRevision }
        );
      }
      target = { kind: "existing_module", moduleId: module.id };
      targetLabel = `修改模块「${module.title}」`;
      targetScopeDescription =
        module.scope === "global"
          ? "全局（含普通授权目录与全部项目）"
          : module.scope === "projects"
            ? "全部已登记项目"
            : `项目「${this.deps.projectStore.getProject(module.projectId ?? "")?.name ?? module.projectId}」`;
      baseRevision = module.revision;
      baseContent = module.content;
      baseFields = {
        title: module.title,
        enabled: module.enabled,
        order: module.order,
        maxChars: module.maxChars,
      };
      resultScope = module.scope;
      resultProjectId = module.projectId;
      defaultTitle = module.title;
    } else if (rawInput.target.kind === "new_module") {
      assertAllowedKeys(rawInput.target, new Set(["kind", "scope", "projectId"]), "target");
      const scope = rawInput.target.scope;
      if (scope !== "project" && scope !== "projects") {
        throw new ManagementQueryError(
          400,
          "invalid_draft_target",
          "新建模块草稿的作用范围只能是 project（指定已登记项目）或 projects（全部已登记项目），不允许 global（避免进入普通目录上下文）"
        );
      }
      if (rawInput.expectedBaseRevision !== undefined) {
        throw new ManagementQueryError(400, "invalid_draft", "新建模块目标没有既有 revision，不能传 expectedBaseRevision");
      }
      let pid: string | null = null;
      if (scope === "project") {
        if (typeof rawInput.target.projectId !== "string" || !rawInput.target.projectId.trim()) {
          throw new ManagementQueryError(400, "invalid_draft_target", "指定项目的新建模块草稿必须提供 projectId");
        }
        const proj = this.deps.projectStore.getProject(rawInput.target.projectId);
        if (!proj) throw new ManagementQueryError(404, "project_not_found", "目标已登记项目不存在");
        this.assertProjectScopeAllowed(identity, proj.id);
        pid = proj.id;
        targetScopeDescription = `项目「${proj.name}」`;
      } else {
        this.assertProjectScopeAllowed(identity, null);
        targetScopeDescription = "全部已登记项目（不含普通授权目录）";
      }
      target = { kind: "new_module", scope, projectId: pid };
      resultScope = scope;
      resultProjectId = pid;
      baseRevision = null;
      baseContent = "";
      baseFields = {
        title: "",
        enabled: true,
        order: scope === "projects" ? 300 : 300,
        maxChars: null,
      };
      defaultTitle = "";
      targetLabel = `新建模块${changes.title ? `「${changes.title}」` : ""}`;
    } else {
      throw new ManagementQueryError(400, "invalid_draft_target", "target.kind 必须是 existing_module 或 new_module");
    }

    const resulting: PromptDraftResultingPreview = {
      title: changes.title !== undefined ? changes.title : defaultTitle,
      content: changes.content !== undefined ? changes.content : baseContent,
      enabled: changes.enabled !== undefined ? changes.enabled : baseFields.enabled,
      order: changes.order !== undefined ? changes.order : baseFields.order,
      maxChars: changes.maxChars !== undefined ? changes.maxChars : baseFields.maxChars,
      scope: resultScope,
      projectId: resultProjectId,
    };
    if (target.kind === "new_module") {
      if (!resulting.title.trim()) {
        throw new ManagementQueryError(400, "invalid_draft", "新建模块草稿必须在 changes.title 提供非空模块名称");
      }
      if (!resulting.content.trim()) {
        throw new ManagementQueryError(400, "invalid_draft", "新建模块草稿必须在 changes.content 提供非空正文");
      }
    }
    const fieldChanges = computeFieldChanges({ ...baseFields, content: baseContent }, resulting);
    if (fieldChanges.length === 0) {
      throw new ManagementQueryError(400, "invalid_draft", "提议内容与当前生效配置完全一致，没有可审阅的差异");
    }

    const evidenceSummaries: PromptDraftEvidenceSummary[] = [];
    if (evidenceIds.length > 0) {
      const visible = this.deps.getVisibleActivityEntries(identity, evidenceIds);
      const uniqueRequested = new Set(evidenceIds).size;
      if (visible.length !== uniqueRequested) {
        throw new ManagementQueryError(
          403,
          "activity_evidence_forbidden",
          "部分依据活动不存在或不在该身份的可见范围内，已拒绝引用且不返回其内容"
        );
      }
      for (const entry of visible) {
        evidenceSummaries.push({
          id: entry.id,
          timestamp: entry.timestamp,
          tool: entry.tool,
          status: entry.status,
          ...(entry.execution ? { execution: entry.execution } : {}),
          summary: redactManagementText(entry.summary).slice(0, 400),
        });
      }
    }

    // 配额与保留上限：每个提议者最多 20 份待审草稿；总记录最多 100 条，超限时先清理最早已审结草稿。
    const pendingForProposer = [...this.records.values()].filter(
      (r) => r.proposerTokenId === identity.tokenId && r.status === "pending"
    ).length;
    if (pendingForProposer >= MAX_PENDING_PER_PROPOSER) {
      throw new ManagementQueryError(
        429,
        "draft_quota_exceeded",
        `当前身份待审草稿已达 ${MAX_PENDING_PER_PROPOSER} 份上限，请撤回部分草稿或等待桌面审阅`
      );
    }
    if (this.records.size >= MAX_TOTAL_DRAFTS) {
      const oldestDecided = [...this.records.values()]
        .filter((r) => r.status !== "pending")
        .sort((a, b) => a.createdAt - b.createdAt);
      const toPrune = Math.min(oldestDecided.length, Math.max(1, this.records.size - MAX_TOTAL_DRAFTS + 1));
      for (let i = 0; i < toPrune; i++) this.records.delete(oldestDecided[i].id);
      if (this.records.size >= MAX_TOTAL_DRAFTS) {
        throw new ManagementQueryError(
          429,
          "draft_quota_exceeded",
          "草稿存储已达上限且无可清理的已审结草稿，请由桌面维护者清理后再提交"
        );
      }
    }

    const now = this.now();
    const record: PromptDraftRecord = {
      id: `draft_${randomBytes(10).toString("hex")}`,
      proposerTokenId: identity.tokenId,
      proposerLabel: redactManagementText(identity.label).slice(0, 120),
      rationale,
      evidenceActivityIds: evidenceIds,
      evidenceSummaries,
      target,
      targetLabel: target.kind === "new_module" ? `新建模块「${resulting.title}」` : targetLabel,
      targetScopeDescription,
      baseRevision,
      baseScopeFingerprint: this.computeScopeFingerprint(resultScope, resultProjectId),
      baseContent,
      baseFields,
      proposedChanges: changes,
      resultingPreview: resulting,
      fieldChanges,
      diff: diffLines(baseContent, resulting.content, { contextLines: 3 }),
      status: "pending",
      createdAt: now,
      updatedAt: now,
      decidedAt: null,
      decidedBy: null,
      note: null,
      appliedModuleId: null,
      publishVersionId: null,
      rebasedAt: null,
      rebasedBy: null,
      rebaseHistory: [],
    };
    this.records.set(record.id, record);
    this.save();
    this.notify();
    return this.toView(record);
  }

  private evaluateFreshness(record: PromptDraftRecord): PromptDraftFreshness {
    const reasons: string[] = [];
    const targetScope = record.resultingPreview.scope;
    const targetProjectId = record.resultingPreview.projectId;
    const currentScopeFingerprint = this.computeScopeFingerprint(targetScope, targetProjectId);

    let currentRevision: number | null = null;
    let currentContent: string | null = null;
    let liveDiff: TextDiffResult | null = null;

    if (record.target.kind === "existing_module") {
      const current = this.deps.projectStore.getPromptModule(record.target.moduleId);
      if (!current) {
        reasons.push("目标规范模块已被删除，草稿绑定的对象不存在");
        return {
          fresh: false,
          currentRevision: null,
          currentScopeFingerprint,
          conflictReasons: reasons,
          currentContent: null,
          liveDiff: null,
        };
      }
      currentRevision = current.revision;
      currentContent = current.content;
      liveDiff = diffLines(current.content, record.resultingPreview.content, { contextLines: 3 });
      if (current.revision !== record.baseRevision) {
        reasons.push(
          `目标模块版本已从草稿基线 ${record.baseRevision} 变为当前 ${current.revision}（正文或配置在草稿创建后被修改）`
        );
      }
      if (current.scope !== targetScope || current.projectId !== targetProjectId) {
        reasons.push("目标模块作用范围已发生变化，不再属于草稿原绑定范围");
      }
    }
    if (currentScopeFingerprint !== record.baseScopeFingerprint) {
      reasons.push("目标作用范围内的其他模块或排序/启停配置发生并行变化，原差异基准环境已失效，需重新比较");
    }
    return {
      fresh: reasons.length === 0,
      currentRevision,
      currentScopeFingerprint,
      conflictReasons: reasons,
      currentContent,
      liveDiff,
    };
  }

  private toView(record: PromptDraftRecord): PromptDraftView {
    return {
      ...clonePlain(record),
      freshness: this.evaluateFreshness(record),
    };
  }

  listDraftsForDesktop(): PromptDraftView[] {
    return [...this.records.values()]
      .sort((a, b) => {
        if (a.status !== b.status) {
          if (a.status === "pending") return -1;
          if (b.status === "pending") return 1;
        }
        return b.createdAt - a.createdAt || a.id.localeCompare(b.id);
      })
      .map((r) => this.toView(r));
  }

  listDraftsForIdentity(identity: ManagementIdentity, statusFilter?: string): PromptDraftView[] {
    this.requireProposeCapability(identity);
    this.assertManagementAvailable();
    return [...this.records.values()]
      .filter((r) => r.proposerTokenId === identity.tokenId)
      .filter((r) => (statusFilter ? r.status === statusFilter : true))
      .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
      .map((r) => this.toView(r));
  }

  getDraftForIdentity(identity: ManagementIdentity, draftId: string): PromptDraftView {
    this.requireProposeCapability(identity);
    this.assertManagementAvailable();
    const record = this.records.get(draftId);
    if (!record || record.proposerTokenId !== identity.tokenId) {
      throw new ManagementQueryError(404, "draft_not_found", "未找到该草稿");
    }
    return this.toView(record);
  }

  /** 提议者撤回/删除自己的草稿记录：只删草稿文件中的记录，绝不触碰模块正文。 */
  deleteOwnDraft(identity: ManagementIdentity, draftId: string): boolean {
    this.requireProposeCapability(identity);
    this.assertManagementAvailable();
    const record = this.records.get(draftId);
    if (!record || record.proposerTokenId !== identity.tokenId) {
      throw new ManagementQueryError(404, "draft_not_found", "未找到该草稿");
    }
    if (record.status === "published") {
      throw new ManagementQueryError(409, "draft_already_published", "已发布草稿属于历史记录，不能由提议者删除");
    }
    this.records.delete(draftId);
    this.save();
    this.notify();
    return true;
  }

  // ---- 桌面操作（不经过管理令牌身份，仅由桌面 IPC 调用） ----------------------

  rejectDraftOnDesktop(draftId: string, options?: { note?: string; actorLabel?: string }): PromptDraftView {
    const record = this.records.get(draftId);
    if (!record) throw new Error("未找到该草稿");
    if (record.status === "published") {
      throw new Error("该草稿已发布生效，如需撤销请在版本历史中回滚");
    }
    if (record.status === "pending") {
      record.status = "rejected";
      record.decidedAt = this.now();
      record.decidedBy = sanitizeDesktopActorLabel(options?.actorLabel);
      record.note =
        options?.note && typeof options.note === "string" && options.note.trim()
          ? redactManagementText(options.note.trim()).slice(0, 500)
          : null;
      record.updatedAt = this.now();
      this.save();
      this.notify();
    }
    return this.toView(record);
  }

  deleteDraftOnDesktop(draftId: string): boolean {
    if (!this.records.has(draftId)) return false;
    this.records.delete(draftId);
    this.save();
    this.notify();
    return true;
  }

  // ---- 供桌面发布/版本管理使用的受控接口 -------------------------------------

  getRecordById(draftId: string): PromptDraftRecord | undefined {
    const record = this.records.get(draftId);
    return record ? clonePlain(record) : undefined;
  }

  getViewById(draftId: string): PromptDraftView | undefined {
    const record = this.records.get(draftId);
    return record ? this.toView(record) : undefined;
  }

  evaluateFreshnessFor(record: PromptDraftRecord): PromptDraftFreshness {
    return this.evaluateFreshness(record);
  }

  /** 供发布事务最后一步调用：仅允许 pending → published，持久化草稿并广播变更。 */
  markPublishedOnDesktop(
    draftId: string,
    actorLabel: string,
    options?: {
      note?: string | null;
      appliedModuleId?: string | null;
      publishVersionId?: string | null;
    }
  ): PromptDraftRecord {
    const record = this.records.get(draftId);
    if (!record) throw new Error("未找到该草稿");
    if (record.status !== "pending") {
      throw new Error(
        record.status === "published" ? "该草稿已发布，不能重复标记发布" : "只有待审状态的草稿可以标记发布"
      );
    }
    record.status = "published";
    record.decidedAt = this.now();
    record.decidedBy = sanitizeDesktopActorLabel(actorLabel);
    if (options?.note !== undefined) {
      record.note =
        typeof options.note === "string" && options.note.trim()
          ? redactManagementText(options.note.trim()).slice(0, 500)
          : null;
    }
    if (options?.appliedModuleId !== undefined) record.appliedModuleId = options.appliedModuleId;
    if (options?.publishVersionId !== undefined) record.publishVersionId = options.publishVersionId;
    record.updatedAt = this.now();
    this.save();
    this.notify();
    return clonePlain(record);
  }

  private resolveRebaseBaseline(
    record: PromptDraftRecord,
    expectedCurrentRevision?: number | null
  ):
    | {
        ok: true;
        currentContent: string;
        currentRevision: number | null;
        currentFields: PromptDraftFieldsSnapshot;
        currentScopeFingerprint: string;
      }
    | { ok: false; code: string; error: string } {
    const targetScope = record.resultingPreview.scope;
    const targetProjectId = record.resultingPreview.projectId;
    const currentScopeFingerprint = this.computeScopeFingerprint(targetScope, targetProjectId);

    if (
      expectedCurrentRevision !== undefined &&
      expectedCurrentRevision !== null &&
      (typeof expectedCurrentRevision !== "number" ||
        !Number.isInteger(expectedCurrentRevision) ||
        expectedCurrentRevision < 1)
    ) {
      return {
        ok: false,
        code: "invalid_expected_revision",
        error: "expectedCurrentRevision 必须是正整数或省略",
      };
    }

    if (record.target.kind === "existing_module") {
      const current = this.deps.projectStore.getPromptModule(record.target.moduleId);
      if (!current) {
        return {
          ok: false,
          code: "module_deleted",
          error: "目标规范模块已被删除，不能重新比对基线；请拒绝或删除该草稿后重新提议",
        };
      }
      if (current.sourceKind === "file_reference") {
        return {
          ok: false,
          code: "invalid_target",
          error: "目标为受控文件引用模块，正文由获批来源快照决定，不能经文本草稿重比对改写",
        };
      }
      if (current.scope !== targetScope || current.projectId !== targetProjectId) {
        return {
          ok: false,
          code: "scope_changed",
          error:
            "目标模块当前作用范围已改变，与草稿创建时锁定的作用范围不一致；为防止草稿跟随目标扩权，已拒绝更新基线，请拒绝后重新提议",
        };
      }
      if (
        expectedCurrentRevision !== undefined &&
        expectedCurrentRevision !== null &&
        expectedCurrentRevision !== current.revision
      ) {
        return {
          ok: false,
          code: "draft_stale",
          error: `目标模块当前版本为 ${current.revision}，与操作声明的版本 ${expectedCurrentRevision} 不一致，请刷新最新差异后再确认`,
        };
      }
      return {
        ok: true,
        currentContent: current.content,
        currentRevision: current.revision,
        currentFields: {
          title: current.title,
          enabled: current.enabled,
          order: current.order,
          maxChars: current.maxChars,
        },
        currentScopeFingerprint,
      };
    }

    // new_module：作用范围锁死在草稿原 target.scope / target.projectId，绝不放宽为 global。
    if (targetScope !== "project" && targetScope !== "projects") {
      return {
        ok: false,
        code: "invalid_target_scope",
        error: "新建模块草稿的作用范围不合法，已拒绝更新基线",
      };
    }
    if (targetScope === "project") {
      if (!targetProjectId || !this.deps.projectStore.getProject(targetProjectId)) {
        return {
          ok: false,
          code: "project_deleted",
          error: "目标已登记项目已被移除，不能更新新建模块草稿基线",
        };
      }
    }
    if (expectedCurrentRevision !== undefined && expectedCurrentRevision !== null) {
      return {
        ok: false,
        code: "invalid_expected_revision",
        error: "新建模块目标没有既有模块版本号，不能传 expectedCurrentRevision",
      };
    }
    return {
      ok: true,
      currentContent: "",
      currentRevision: null,
      currentFields: { ...record.baseFields },
      currentScopeFingerprint,
    };
  }

  /** 纯读取重新比对预览：返回当前正文、提议正文与基于新基线的差异，不改任何状态。 */
  previewRebaseOnDesktop(draftId: string): PromptDraftRebasePreviewResult {
    const record = this.records.get(draftId);
    if (!record) return { ok: false, code: "draft_not_found", error: "未找到该草稿" };
    const baseline = this.resolveRebaseBaseline(record);
    const current =
      record.target.kind === "existing_module"
        ? this.deps.projectStore.getPromptModule(record.target.moduleId)
        : undefined;
    const targetScope = record.resultingPreview.scope;
    const targetProjectId = record.resultingPreview.projectId;
    const currentScopeFingerprint =
      baseline.ok ? baseline.currentScopeFingerprint : this.computeScopeFingerprint(targetScope, targetProjectId);
    const currentContent = baseline.ok
      ? baseline.currentContent
      : current
        ? current.content
        : record.baseContent;
    const currentFields: PromptDraftFieldsSnapshot = baseline.ok
      ? baseline.currentFields
      : current
        ? {
            title: current.title,
            enabled: current.enabled,
            order: current.order,
            maxChars: current.maxChars,
          }
        : { ...record.baseFields };
    const currentRevision = baseline.ok ? baseline.currentRevision : (current?.revision ?? null);
    const scopeMatches = current
      ? current.scope === targetScope && current.projectId === targetProjectId
      : record.target.kind === "new_module";

    const resultingPreview: PromptDraftResultingPreview = { ...record.resultingPreview };
    const fieldChanges = computeFieldChanges(
      { ...currentFields, content: currentContent },
      resultingPreview
    );
    const resultingDiff = diffLines(currentContent, resultingPreview.content, { contextLines: 3 });
    const fresh = this.evaluateFreshness(record);
    return {
      ok: true,
      preview: {
        draftId: record.id,
        canRebase: record.status === "pending" && baseline.ok,
        reasons:
          record.status !== "pending"
            ? ["只有待审状态的草稿可以重新比对基线"]
            : baseline.ok
              ? fresh.conflictReasons
              : [...fresh.conflictReasons, baseline.error],
        targetExists: record.target.kind === "new_module" || Boolean(current),
        scopeMatches,
        currentContent,
        currentRevision,
        currentFields,
        currentScopeFingerprint,
        proposedContent: resultingPreview.content,
        proposedFields: {
          title: resultingPreview.title,
          enabled: resultingPreview.enabled,
          order: resultingPreview.order,
          maxChars: resultingPreview.maxChars,
        },
        resultingFieldChanges: fieldChanges,
        resultingDiff,
      },
    };
  }

  /**
   * 桌面重新比对当前差异并更新草稿基线：只改草稿记录（基线字段、diff/fieldChanges 与审计备注），
   * 提议正文与展示字段保持提议者提议值不变、作用范围锁死原值；绝不修改任何生效模块正文或权限。
   */
  rebaseDraftOnDesktop(
    draftId: string,
    options?: { expectedCurrentRevision?: number | null; actorLabel?: string; note?: string }
  ): PromptDraftRebaseResult {
    const record = this.records.get(draftId);
    if (!record) return { ok: false, code: "draft_not_found", error: "未找到该草稿" };
    if (record.status !== "pending") {
      return {
        ok: false,
        code: "draft_not_pending",
        error:
          record.status === "published"
            ? "该草稿已发布，不能重新比对基线；如需恢复历史内容请在版本历史中回滚"
            : "该草稿已被拒绝，不能重新比对基线",
      };
    }
    const baseline = this.resolveRebaseBaseline(record, options?.expectedCurrentRevision);
    if (!baseline.ok) return { ok: false, code: baseline.code, error: baseline.error };

    const previous = clonePlain(record);
    const now = this.now();
    const actorLabel = sanitizeDesktopActorLabel(options?.actorLabel);
    const resultingPreview: PromptDraftResultingPreview = {
      ...record.resultingPreview,
      scope: record.resultingPreview.scope,
      projectId: record.resultingPreview.projectId,
    };
    const historyItem: PromptDraftRebaseHistoryItem = {
      rebasedAt: now,
      rebasedBy: actorLabel,
      previousBaseRevision: record.baseRevision,
      newBaseRevision: baseline.currentRevision,
      previousScopeFingerprint: record.baseScopeFingerprint,
      newScopeFingerprint: baseline.currentScopeFingerprint,
      note:
        options?.note && options.note.trim()
          ? redactManagementText(options.note.trim()).slice(0, 300)
          : "桌面维护者重新比对当前差异并更新基线（未修改生效正文）",
    };
    const auditMarker = `【基线重比对】${actorLabel} 于 ${new Date(now).toISOString()} 将基线版本由 ${
      record.baseRevision ?? "新建"
    } 更新为 ${baseline.currentRevision ?? "新建"}`;
    const combinedNote = record.note ? `${record.note}；${auditMarker}` : auditMarker;

    const next: PromptDraftRecord = {
      ...clonePlain(record),
      baseContent: baseline.currentContent,
      baseFields: baseline.currentFields,
      baseRevision: baseline.currentRevision,
      baseScopeFingerprint: baseline.currentScopeFingerprint,
      resultingPreview,
      fieldChanges: computeFieldChanges(
        { ...baseline.currentFields, content: baseline.currentContent },
        resultingPreview
      ),
      diff: diffLines(baseline.currentContent, resultingPreview.content, { contextLines: 3 }),
      updatedAt: now,
      rebasedAt: now,
      rebasedBy: actorLabel,
      rebaseHistory: [...record.rebaseHistory, historyItem].slice(-20),
      note: redactManagementText(combinedNote).slice(-500),
    };

    this.records.set(draftId, next);
    try {
      this.save();
    } catch (err) {
      // 单文件写入失败：先恢复内存原草稿再尝试回写，避免半更新状态。
      this.records.set(draftId, previous);
      try {
        this.save();
      } catch {
        // 内存已恢复原状态；原写盘异常如实上报。
      }
      this.notify();
      return {
        ok: false,
        code: "draft_save_failed",
        error: `更新草稿基线失败，已保留原草稿：${redactManagementText((err as Error).message)}`,
      };
    }
    this.notify();
    return { ok: true, draft: this.toView(next) };
  }

  /** 捕获草稿 Map 事务前快照（深拷贝），供 HubService 发布多文件事务补偿使用。 */
  captureRecordsSnapshot(): Map<string, PromptDraftRecord> {
    const snapshot = new Map<string, PromptDraftRecord>();
    for (const [id, record] of this.records) snapshot.set(id, clonePlain(record));
    return snapshot;
  }

  /** 恢复事务前草稿快照：先恢复内存 Map，再按 persist 参数原子写回 management-drafts.json。 */
  restoreRecordsSnapshot(snapshot: Map<string, PromptDraftRecord>, persist = true): void {
    this.records.clear();
    for (const [id, record] of snapshot) this.records.set(id, clonePlain(record));
    if (persist) this.save();
  }

  /** 供事务协调器在补偿后显式广播一次最新状态。 */
  notifyChanged(): void {
    this.notify();
  }

  /** 绑定模块被外部直接删除时，供版本历史查询既有草稿；不自动改状态。 */
  isModuleReferencedByPendingDraft(moduleId: string): boolean {
    return [...this.records.values()].some(
      (r) => r.status === "pending" && r.target.kind === "existing_module" && r.target.moduleId === moduleId
    );
  }
}
