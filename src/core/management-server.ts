import express, { type NextFunction, type Request, type Response } from "express";
import http, { type Server } from "node:http";
import type { LocalManagementAuthStore, ManagementIdentity } from "./local-management-auth.js";
import {
  ManagementQueryError,
  redactManagementText,
  type ManagementQueryService,
} from "./management-query.js";
import type { PromptDraftService } from "./prompt-drafts.js";
import { createMcpHttpHandler } from "./mcp-server.js";
import { createManagementMcpServer } from "./management-mcp.js";
import { HUB_VERSION } from "../version.js";

const LOOPBACK_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

const FORWARDING_HEADERS = [
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "forwarded",
  "x-real-ip",
  "cf-connecting-ip",
  "cf-visitor",
  "cf-ipcountry",
  "tailscale-user-login",
  "tailscale-user-name",
];

export interface ManagementServerDeps {
  query: ManagementQueryService;
  authStore: LocalManagementAuthStore;
  drafts?: PromptDraftService;
  isEnabled: () => boolean;
  /** 桌面日志回调：管理 MCP 与门禁只传脱敏元数据，不传令牌明文或草稿正文。 */
  log?: (event: string, meta?: Record<string, unknown>) => void;
}

interface ManagementRequest extends Request {
  managementIdentity?: ManagementIdentity;
}

function getIdentity(req: Request): ManagementIdentity {
  const identity = (req as ManagementRequest).managementIdentity;
  if (!identity) {
    throw new ManagementQueryError(401, "unauthenticated", "缺少有效的管理身份");
  }
  return identity;
}

function getQueryString(req: Request, key: string): string | undefined {
  const raw = req.query[key];
  return typeof raw === "string" ? raw : undefined;
}

function getQueryLimit(req: Request): number | undefined {
  const raw = getQueryString(req, "limit");
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) {
    throw new ManagementQueryError(400, "invalid_limit", "limit 必须是正整数");
  }
  return Number(raw);
}

/**
 * 本机管理 Express 应用（独立实例，绝不挂载到承接公网转发的 HubService.app）。
 * 只挂 /management/v1 命名空间；所有请求先过回环/转发头/Origin/启停门禁再鉴权与裁剪。
 */
export function createManagementExpressApp(deps: ManagementServerDeps): express.Express {
  const app = express();
  app.set("trust proxy", false);
  app.disable("x-powered-by");

  app.use((req: Request, res: Response, next: NextFunction) => {
    const remote = req.socket.remoteAddress ?? "";
    if (!LOOPBACK_ADDRESSES.has(remote) || !req.path.startsWith("/management/v1")) {
      res.status(404).end();
      return;
    }
    for (const header of FORWARDING_HEADERS) {
      if (req.headers[header] !== undefined) {
        res.status(404).end();
        return;
      }
    }
    if (req.headers.origin !== undefined) {
      res.status(403).json({ error: "origin_header_not_allowed" });
      return;
    }
    if (!deps.isEnabled()) {
      res.status(503).json({
        error: "management_disabled",
        error_description: "本机管理入口已在桌面停用，所有管理请求均被拒绝。",
      });
      return;
    }
    next();
  });

  app.use((req: Request, res: Response, next: NextFunction) => {
    const header = req.headers.authorization;
    const token =
      typeof header === "string" && header.toLowerCase().startsWith("bearer ")
        ? header.slice(7).trim()
        : "";
    const auth = deps.authStore.authenticate(token || undefined);
    if (!auth.ok) {
      res.setHeader("WWW-Authenticate", 'Bearer realm="gemini-web-mcp-management"');
      res.status(401).json({ error: "invalid_management_token", reason: auth.reason });
      return;
    }
    (req as ManagementRequest).managementIdentity = auth.identity;
    next();
  });

  app.get("/management/v1/overview", (_req, res, next) => {
    try {
      res.json(deps.query.getOverview(getIdentity(_req)));
    } catch (err) {
      next(err);
    }
  });

  app.get("/management/v1/environment", (req, res, next) => {
    try {
      res.json(deps.query.getEnvironment(getIdentity(req), getQueryString(req, "projectId")));
    } catch (err) {
      next(err);
    }
  });

  app.get("/management/v1/modules", (req, res, next) => {
    try {
      res.json(deps.query.listModules(getIdentity(req), getQueryString(req, "projectId")));
    } catch (err) {
      next(err);
    }
  });

  app.get("/management/v1/context", (req, res, next) => {
    try {
      res.json(deps.query.getContext(getIdentity(req), getQueryString(req, "projectId")));
    } catch (err) {
      next(err);
    }
  });

  app.get("/management/v1/activities", (req, res, next) => {
    try {
      res.json(
        deps.query.listActivities(getIdentity(req), {
          projectId: getQueryString(req, "projectId"),
          tool: getQueryString(req, "tool"),
          execution: getQueryString(req, "execution"),
          status: getQueryString(req, "status"),
          limit: getQueryLimit(req),
        })
      );
    } catch (err) {
      next(err);
    }
  });

  app.get("/management/v1/diagnostics/command-failures", (req, res, next) => {
    try {
      res.json(
        deps.query.getCommandFailureDiagnostics(getIdentity(req), {
          projectId: getQueryString(req, "projectId"),
          limit: getQueryLimit(req),
        })
      );
    } catch (err) {
      next(err);
    }
  });

  const draftVersion = () => ({ apiVersion: "1", hubVersion: HUB_VERSION });

  app.post(
    "/management/v1/drafts",
    express.json({ limit: "512kb" }),
    (req, res, next) => {
      try {
        if (!deps.drafts) throw new ManagementQueryError(503, "draft_service_unavailable", "草稿服务不可用");
        const draft = deps.drafts.submitDraft(getIdentity(req), req.body);
        res.status(201).json({ version: draftVersion(), draft });
      } catch (err) {
        next(err);
      }
    }
  );

  app.get("/management/v1/drafts", (req, res, next) => {
    try {
      if (!deps.drafts) throw new ManagementQueryError(503, "draft_service_unavailable", "草稿服务不可用");
      res.json({
        version: draftVersion(),
        drafts: deps.drafts.listDraftsForIdentity(getIdentity(req), getQueryString(req, "status")),
      });
    } catch (err) {
      next(err);
    }
  });

  app.get("/management/v1/drafts/:id", (req, res, next) => {
    try {
      if (!deps.drafts) throw new ManagementQueryError(503, "draft_service_unavailable", "草稿服务不可用");
      res.json({
        version: draftVersion(),
        draft: deps.drafts.getDraftForIdentity(getIdentity(req), String(req.params.id)),
      });
    } catch (err) {
      next(err);
    }
  });

  app.delete("/management/v1/drafts/:id", (req, res, next) => {
    try {
      if (!deps.drafts) throw new ManagementQueryError(503, "draft_service_unavailable", "草稿服务不可用");
      const removed = deps.drafts.deleteOwnDraft(getIdentity(req), String(req.params.id));
      res.json({ version: draftVersion(), removed, id: String(req.params.id) });
    } catch (err) {
      next(err);
    }
  });

  // 管理 MCP 只挂在独立回环管理应用的 /management/v1 前缀下，原样继承上方回环/转发头/Origin/启停与
  // Bearer 实时鉴权门禁；express.json 放在鉴权之后，避免未通过鉴权的请求被解析请求体。
  // 复用 createMcpHttpHandler 的无状态 Streamable HTTP 实现：每个 POST 新建 McpServer 与 transport，
  // 身份闭包绑定本次请求刚通过 authenticate 实时校验的 ManagementIdentity，撤销/到期/停用后下一请求立即被拒。
  const mcpTransportLog = (event: string, meta?: Record<string, unknown>) => {
    if (!deps.log) return;
    const safeMeta: Record<string, unknown> = { ...(meta ?? {}) };
    if (typeof safeMeta.message === "string") {
      safeMeta.message = redactManagementText(safeMeta.message).slice(0, 200);
    }
    const suffix = event.replace(/^mcp\.http\./, "");
    deps.log(`management.mcp.${suffix}`, safeMeta);
  };
  const mcpHttpHandler = createMcpHttpHandler(
    (req) =>
      createManagementMcpServer({
        query: deps.query,
        drafts: deps.drafts,
        getIdentity: () => getIdentity(req),
        isEnabled: deps.isEnabled,
        log: deps.log,
      }),
    mcpTransportLog
  );
  app.all("/management/v1/mcp", express.json({ limit: "512kb" }), mcpHttpHandler);

  // 未匹配的 /management/v1 路径统一返回 JSON 404（包括任何 publish/approve/rollback 探测）。
  app.use((_req, res) => {
    res.status(404).json({ error: "not_found" });
  });

  // 统一错误出口：只暴露结构化状态码与安全文案，不把未知异常堆栈或内部路径发给调用方。
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    void _next;
    if (err instanceof ManagementQueryError) {
      res.status(err.status).json({
        error: err.code,
        message: err.message,
        ...(err.extra ?? {}),
      });
      return;
    }
    const httpStatus =
      err && typeof err === "object" && "status" in err && typeof (err as { status?: unknown }).status === "number"
        ? (err as { status: number }).status
        : null;
    if (httpStatus !== null && httpStatus >= 400 && httpStatus < 500) {
      res.status(httpStatus).json({ error: "invalid_request" });
      return;
    }
    res.status(500).json({ error: "internal_management_error" });
  });

  return app;
}

/** 固定绑定到 127.0.0.1（硬编码 IPv4 回环，不接受 host 参数），返回服务实例与实际端口。 */
export function startManagementHttpServer(
  app: express.Express,
  port: number
): Promise<{ server: Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      const addr = server.address();
      const boundPort = typeof addr === "object" && addr ? addr.port : port;
      resolve({ server, port: boundPort });
    });
  });
}

export function closeHttpServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}
