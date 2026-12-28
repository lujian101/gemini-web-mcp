import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { ManagementIdentity } from "./local-management-auth.js";
import {
  ManagementQueryError,
  redactManagementText,
  type ManagementQueryService,
} from "./management-query.js";
import type { PromptDraftService } from "./prompt-drafts.js";
import { HUB_VERSION } from "../version.js";

export interface ManagementMcpDeps {
  query: ManagementQueryService;
  drafts?: PromptDraftService;
  /** 返回当前 HTTP 请求刚通过实时鉴权的管理身份（每个请求闭包独立，不跨请求缓存）。 */
  getIdentity: () => ManagementIdentity;
  isEnabled: () => boolean;
  /** 脱敏元数据日志回调（只传工具名/状态码/错误码，绝不传令牌明文或草稿正文）。 */
  log?: (event: string, meta?: Record<string, unknown>) => void;
}

type ToolPayload = Record<string, unknown>;

const READ_ONLY_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
};
const PROPOSE_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
};
const WITHDRAW_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
};

function draftVersion() {
  return { apiVersion: "1", hubVersion: HUB_VERSION };
}

function okResult(payload: ToolPayload): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

function errorResult(body: ToolPayload): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(body) }],
    structuredContent: body,
  };
}

/**
 * 管理工具统一执行包装：兜底管理启停门禁，原样映射 ManagementQueryError 为结构化 isError 结果，
 * 未知异常记录脱敏日志并返回固定安全错误（绝不把堆栈、内部路径或凭据发给调用方）。
 */
async function runTool(
  deps: ManagementMcpDeps,
  tool: string,
  action: () => ToolPayload
): Promise<CallToolResult> {
  try {
    if (!deps.isEnabled()) {
      throw new ManagementQueryError(503, "management_disabled", "本机管理入口已停用");
    }
    const payload = action();
    deps.log?.("management.mcp.tool.succeeded", { tool });
    return okResult(payload);
  } catch (err) {
    if (err instanceof ManagementQueryError) {
      deps.log?.("management.mcp.tool.rejected", {
        tool,
        status: err.status,
        code: err.code,
      });
      return errorResult({
        error: err.code,
        message: err.message,
        status: err.status,
        ...(err.extra ?? {}),
      });
    }
    const rawMessage = err instanceof Error ? err.message : String(err);
    deps.log?.("management.mcp.tool.error", {
      tool,
      message: redactManagementText(rawMessage).slice(0, 200),
    });
    return errorResult({
      error: "internal_management_error",
      message: "管理工具执行失败",
      status: 500,
    });
  }
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function nonEmptyDraftId(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * 与 management-server.ts 的 getQueryLimit 保持同一语义：
 * 未传返回 undefined；数字须为非负整数、字符串须为纯十进制数字（/^\d+$/），否则 400 invalid_limit；
 * 上下界收敛由 ManagementQueryService 内部处理（与 HTTP 一致）。
 */
function parseManagementLimit(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  const raw =
    typeof value === "number" && Number.isInteger(value) && value >= 0 ? String(value) : value;
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) {
    throw new ManagementQueryError(400, "invalid_limit", "limit 必须是正整数");
  }
  return Number(raw);
}

function requireDrafts(deps: ManagementMcpDeps): PromptDraftService {
  if (!deps.drafts) {
    throw new ManagementQueryError(503, "draft_service_unavailable", "草稿服务不可用");
  }
  return deps.drafts;
}

const PROJECT_SCOPE_NOTE =
  "只能访问当前管理令牌获准项目范围内的内容，越权项目一律拒绝且不泄露目标信息。";
const NO_PUBLISH_NOTE =
  "管理 MCP 不提供发布、批准、回滚或基线重比对工具，这些操作只能在桌面执行。";

/**
 * 本机管理 MCP 服务（无状态，由 createMcpHttpHandler 在每个 HTTP POST 上新建实例）。
 * 只注册固定 10 个查询与草稿提议/撤回工具，全部直接复用 ManagementQueryService 与 PromptDraftService，
 * 不实现也不转调任何发布、批准、拒绝、回滚、基线重比对或权限/目录修改能力。
 */
export function createManagementMcpServer(deps: ManagementMcpDeps): McpServer {
  const server = new McpServer({
    name: "gemini-web-mcp-management",
    version: HUB_VERSION,
  });

  server.registerTool(
    "management_get_overview",
    {
      title: "读取管理身份与概览",
      description: `有效管理令牌即可调用（与 GET /management/v1/overview 一致，不要求特定读取能力）。返回当前令牌身份 principal、能力目录 capabilityCatalog（含 granted 标记）与按项目范围裁剪后的项目列表。${PROJECT_SCOPE_NOTE}参数为空对象。`,
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: z.object({}).passthrough(),
    },
    () => runTool(deps, "management_get_overview", () => deps.query.getOverview(deps.getIdentity()))
  );

  server.registerTool(
    "management_get_environment",
    {
      title: "读取执行环境与开发工具摘要",
      description: `需要 environment:read 能力。返回按桌面勾选过滤的执行环境摘要、开发工具探测版本与单独标注的人工建议。${PROJECT_SCOPE_NOTE}可选参数 projectId（字符串）。`,
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: z.object({ projectId: z.unknown().optional() }).passthrough(),
    },
    (args) =>
      runTool(deps, "management_get_environment", () =>
        deps.query.getEnvironment(deps.getIdentity(), args.projectId as string | undefined)
      )
  );

  server.registerTool(
    "management_list_modules",
    {
      title: "读取作用范围内规范模块",
      description: `需要 modules:read 能力。返回作用范围内可见规范模块的已批准正文、revision 版本号、启停与来源元数据。${PROJECT_SCOPE_NOTE}可选参数 projectId（字符串）。`,
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: z.object({ projectId: z.unknown().optional() }).passthrough(),
    },
    (args) =>
      runTool(deps, "management_list_modules", () =>
        deps.query.listModules(deps.getIdentity(), args.projectId as string | undefined)
      )
  );

  server.registerTool(
    "management_get_context",
    {
      title: "读取最终上下文预览正文",
      description: `需要 context:read 能力。返回最终上下文预览正文 mergedText 与章节来源/截断/重复/冲突分析；未同时授予 activities:read 时不返回 lastActualReturn 活动返回预览。纯只读，不调用工具或修改会话。${PROJECT_SCOPE_NOTE}可选参数 projectId（字符串，不传为全局）。`,
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: z.object({ projectId: z.unknown().optional() }).passthrough(),
    },
    (args) =>
      runTool(deps, "management_get_context", () =>
        deps.query.getContext(deps.getIdentity(), args.projectId as string | undefined)
      )
  );

  server.registerTool(
    "management_list_activities",
    {
      title: "读取按范围裁剪的脱敏活动记录",
      description: `需要 activities:read 能力。返回按项目范围裁剪、白名单字段输出并二次凭据脱敏的活动记录。${PROJECT_SCOPE_NOTE}可选参数：projectId、tool、execution、status、limit（非负整数或十进制整数字符串，非法值返回 invalid_limit）。`,
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: z
        .object({
          projectId: z.unknown().optional(),
          tool: z.unknown().optional(),
          execution: z.unknown().optional(),
          status: z.unknown().optional(),
          limit: z.unknown().optional(),
        })
        .passthrough(),
    },
    (args) =>
      runTool(deps, "management_list_activities", () =>
        deps.query.listActivities(deps.getIdentity(), {
          projectId: args.projectId as string | undefined,
          tool: optionalString(args.tool),
          execution: optionalString(args.execution),
          status: optionalString(args.status),
          limit: parseManagementLimit(args.limit),
        })
      )
  );

  server.registerTool(
    "management_get_command_failures",
    {
      title: "读取命令失败诊断摘要",
      description: `需要 activities:read 能力；只有同时具备 environment:read 时才附带 environmentAnalysis 环境缺项分析。用于「读取失败摘要 → 核对运行环境 → 提议规范草稿」诊断入口，返回内容已脱敏。${PROJECT_SCOPE_NOTE}可选参数：projectId、limit（非负整数或十进制整数字符串）。`,
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: z
        .object({ projectId: z.unknown().optional(), limit: z.unknown().optional() })
        .passthrough(),
    },
    (args) =>
      runTool(deps, "management_get_command_failures", () =>
        deps.query.getCommandFailureDiagnostics(deps.getIdentity(), {
          projectId: args.projectId as string | undefined,
          limit: parseManagementLimit(args.limit),
        })
      )
  );

  server.registerTool(
    "management_submit_draft",
    {
      title: "提交规范修改草稿",
      description:
        "需要 drafts:propose 能力。只提交草稿供桌面维护者审阅，不能在管理端批准发布；" +
        NO_PUBLISH_NOTE +
        "参数：rationale（必填 1–2000 字符修改依据）、target（{ kind: \"existing_module\", moduleId } 或 { kind: \"new_module\", scope: \"project\" | \"projects\", projectId? }）、changes（仅允许 title、content、enabled、order、maxChars 字段）、可选 expectedBaseRevision（正整数）与 evidenceActivityIds（需同时具备 activities:read）。严格字段白名单由草稿服务整单校验，权限、审批策略、目录扩权或作用范围字段会被拒绝；只能提议令牌获准项目范围内的目标。",
      annotations: PROPOSE_ANNOTATIONS,
      // 关键防剥离：不使用嵌套 Zod shape 解析（Zod 默认 strip 未声明键会吞掉越权字段），
      // 顶层 passthrough 保留全部原始键与嵌套原始值，原样交给 submitDraft 的白名单断言返回 400 forbidden_draft_field。
      inputSchema: z.object({}).passthrough(),
    },
    (rawArgs) =>
      runTool(deps, "management_submit_draft", () => {
        const drafts = requireDrafts(deps);
        const draft = drafts.submitDraft(deps.getIdentity(), rawArgs);
        return { version: draftVersion(), draft };
      })
  );

  server.registerTool(
    "management_list_drafts",
    {
      title: "列出本人提议的草稿",
      description: `需要 drafts:propose 能力。只列出当前管理令牌自己提交的规范草稿（含基线 revision、差异与 freshness 新鲜度），不能查看其他令牌的草稿。可选参数 status（字符串原样筛选，如 pending、rejected、published，不加额外枚举限制）。${NO_PUBLISH_NOTE}`,
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: z.object({ status: z.unknown().optional() }).passthrough(),
    },
    (args) =>
      runTool(deps, "management_list_drafts", () => {
        const drafts = requireDrafts(deps);
        return {
          version: draftVersion(),
          drafts: drafts.listDraftsForIdentity(deps.getIdentity(), optionalString(args.status)),
        };
      })
  );

  server.registerTool(
    "management_get_draft",
    {
      title: "读取本人单份草稿详情",
      description: `需要 drafts:propose 能力。按 draftId 读取当前管理令牌自己提交的草稿详情；草稿不存在或属于其他令牌均返回 404 draft_not_found。参数：draftId（字符串）。`,
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: z.object({ draftId: z.unknown().optional() }).passthrough(),
    },
    (args) =>
      runTool(deps, "management_get_draft", () => {
        const drafts = requireDrafts(deps);
        return {
          version: draftVersion(),
          draft: drafts.getDraftForIdentity(deps.getIdentity(), nonEmptyDraftId(args.draftId)),
        };
      })
  );

  server.registerTool(
    "management_withdraw_draft",
    {
      title: "撤回本人待审或已拒绝草稿",
      description: `需要 drafts:propose 能力。撤回（删除）当前管理令牌自己提交的待审或已拒绝草稿记录，对应 DELETE /management/v1/drafts/:id；已发布草稿返回 409 draft_already_published。本操作只删除草稿记录，绝不修改生效规范正文或任何权限。参数：draftId（字符串）。`,
      annotations: WITHDRAW_ANNOTATIONS,
      inputSchema: z.object({ draftId: z.unknown().optional() }).passthrough(),
    },
    (args) =>
      runTool(deps, "management_withdraw_draft", () => {
        const drafts = requireDrafts(deps);
        const draftId = nonEmptyDraftId(args.draftId);
        const removed = drafts.deleteOwnDraft(deps.getIdentity(), draftId);
        return { version: draftVersion(), removed, id: draftId };
      })
  );

  return server;
}
