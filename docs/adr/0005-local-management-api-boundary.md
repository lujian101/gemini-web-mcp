# ADR 0005：本机管理接口采用独立回环监听、专用令牌库与能力分权

- 状态：已接受（accepted）
- 日期：2026-12-24
- 关联：`.scratch/context-and-authorization/spec.md`「开放管理」、实施票 `13-read-api` 至 `16-local-mcp`

## 背景

本机助手（如本地 CLI 编程助手）需要读取命令失败摘要、执行环境与生效规范，并后续提交规范草稿。现有 `HubService.app` 虽监听回环地址，但同时承接 Tailscale Funnel 443 与自备反向代理的公网转发流量；桌面已有基于内存 `adminToken` 的 `/admin/*` 控制接口，以及面向 Gemini Web 的 OAuth 2.1 令牌库 `AuthStore`。若把管理读取挂到 `HubService.app` 或复用上述任一凭据，普通远程 Gemini 请求一旦通过鉴权或路由混淆即可读取完整项目正文（活动预览 4 KB 限制与凭据脱敏保护不了全文正文），外发后无法收回。

## 决定

1. **物理路由与监听隔离**：管理 API 由独立 Express 应用 `createManagementExpressApp` 承载，只注册 `/management/v1/*` 命名空间，挂在独立 `http.Server` 上并硬编码绑定 `127.0.0.1`。绝不挂载到 `HubService.app`，因此公网隧道转发的请求在 `HubService.app` 上只能得到路由不存在的 404。默认 `config.json` `managementEnabled: false` 不监听；开启并完成绑定后套接字保留，停用（`managementEnabled` 为 false）时该端口对一切请求返回 503（启停顺序与并发不变量见第 7 条）。
2. **纵深请求来源门禁**：进入鉴权前校验 socket 来源为回环地址（非回环 404）、拒绝任何代理转发头（`x-forwarded-for`、`forwarded`、`x-real-ip`、`cf-connecting-ip`、`tailscale-user-login` 等，存在即 404，防止端口被额外反代转发后把远端流量伪装成本机回环），并拒绝携带浏览器 `Origin` 头的请求（403，防浏览器跨站与 DNS rebinding）。
3. **专用令牌库与哈希存储**：管理令牌 `gwm_local_<base64url(32B)>` 由桌面 IPC 签发，只在 `management-auth.json`（`mode: 0600`）保存 SHA-256 哈希与非秘密标识 `mt_…`；与 `AuthStore`（OAuth 令牌）和进程内 `adminToken` 不互通。每次请求实时核对 `revokedAt` 与 `expiresAt` 并构造新的 `ManagementIdentity`（不缓存会话身份），撤销或到期立即 401。
4. **四项只读能力与一项独立提议能力、项目范围绑定**：只读能力限定为 `environment:read`、`modules:read`、`context:read`、`activities:read`（0.25.0 起另增第五项独立能力 `drafts:propose`，既有令牌不自动获得）；每个令牌绑定 `allowedProjectIds`（`null` 为全部已登记项目，数组为固定项目 ID 集合）及可选的 `includeGlobalActivities`（默认 false）。越权项目返回 403 且不包含目标项目名称、路径或正文；`context:read` 响应在未同时具备 `activities:read` 时剔除 `lastActualReturn`；活动记录以白名单字段输出并做递归敏感键剔除与凭据模式脱敏。
5. **查询逻辑单一服务层**：`ManagementQueryService` 持有全部能力裁剪、项目隔离与脱敏逻辑；HTTP 路由与管理 MCP 工具（自 `0.27.0` 起实现，挂在独立管理端口的 `POST /management/v1/mcp`）只负责鉴权参数提取与协议映射，两者调用同一服务实例；草稿读写同样与 HTTP 草稿端点共用同一 `PromptDraftService` 实例与配额。
6. **管理写入三权分离**：读取能力不含提议能力（`drafts:propose` 自 `0.25.0` 起单独授予）；草稿创建、撤回、删除或桌面拒绝均不改变生效正文；自 `0.26.0` 起发布、基线重比对与版本回滚只在桌面通过 Electron 主进程专用 IPC（`HubService.approvePromptDraftOnDesktop` / `rebasePromptDraftOnDesktop` / `rollbackPromptVersionOnDesktop`）由管理者确认执行（分权与回滚不变量详见 ADR 0006），管理 HTTP 不存在发布/批准/回滚路由（返回 404），管理 MCP（自 `0.27.0` 起挂在独立管理端口的 `POST /management/v1/mcp`，固定 10 个查询与草稿提议/查看/撤回工具）同样只复用 `ManagementQueryService` 查询与 `PromptDraftService` 草稿提议/查看/撤回服务方法，不开放批准、发布、回滚、拒绝或基线重比对入口。所有管理接口不提供审批修改、目录扩权、凭据读取或公网隧道操作。
7. **启停状态机与并发不变量（自 `0.29.1` 起明确并加固）**：交互式 `setManagementEnabled(true)` 采用「先绑定、后落配置」——先在 `managementEnabled` 仍为 `false`（门禁 fail-closed 返回 503）的状态下完成 `127.0.0.1` 监听绑定，成功后才写入 `config.json` `managementEnabled: true`；绑定失败（如 `EADDRINUSE`）保持内存与磁盘 `managementEnabled: false`，绝不出现「配置已开启但端口未监听」半状态，且每次开关调用都在 `finally` 中恰好推送一次 `state-changed` 最终真实快照。所有 `setManagementEnabled` 调用经实例内串行链按提交顺序执行，单次失败不阻塞后续排队调用；`ensureManagementServerStarted` 对进行中启动使用单飞 Promise 复用（不重复创建第二个 `http.Server`），对异常关闭残留的未监听实例先清引用再重启。停用 `setManagementEnabled(false)` 先落 `managementEnabled: false` 使门禁立即返回 503，同时保留已绑定的回环监听套接字（与主服务 `/mcp` `paused` 开关模型一致，避免端口释放/重绑抖动与端口被抢窗口），下次开启直接复用该监听套接字。`close()` 置 `closing` 标志并先等待进行中的启动 Promise 落定：启动过程中若 `closing` 已置位则直接关闭新建 `server` 而不赋给实例字段，关闭后新的开启请求直接拒绝。开机自启（`start()` 读取已持久化的 `managementEnabled: true`）保留「尝试绑定、失败记 `management.http.start_failed` 日志并保留配置意图」语义，与交互式开启失败不落 `true` 相区分。快照 `management.listening` 按 `managementServer?.listening` 实际状态计算；桌面 `ManagementAccessCard.tsx` 开关处理补充 IPC 异常 `catch` 兜底，端口说明按 `enabled` 与 `listening` 组合区分「当前监听」「套接字保留但入口已关闭」与「尚未监听」。

## 未采用的替代方案

- **复用 `HubService.app` 的 `/admin/*` + `adminToken`**：`adminToken` 权限过大（可清空授权、生成配对码），且路由挂在公网转发应用上，一旦反代伪造回环转发或桌面 token 泄漏即失守。
- **仅检查 `remoteAddress` 回环判断「本机」**：Tailscale Funnel 与反向代理转发到回环监听时源地址同样是 `127.0.0.1`，单看 socket 地址无法区分本机进程与公网转发流量，必须结合「不挂在转发应用上 + 拒绝转发头」双重措施。
- **复用 OAuth client_credentials 或扩展 OAuth scope**：OAuth 客户端与令牌用于 Gemini Web 授权连接，桌面「撤销此连接」「吊销全部凭证」与公开 `/oauth/revoke` 都会误伤管理身份或反之，生命周期与管理界面也会混淆。
- **请求时实时从源文件读取正文返回管理端**：会引入未审内容泄漏与路径竞态；模块与最终上下文均只读取本工具已批准快照/配置，来源检查只在桌面显式审阅流程执行。

## 后果与验证

- 桌面需要在「安全与权限」页显式开启管理入口并签发令牌；`management-auth.json` 纳入 `.gitignore` 与项目严禁入库清单。
- 隔离测试（`tests/local-management-api.test.ts`）覆盖无凭据/普通 OAuth 令牌/`adminToken` 401、公网 `/mcp` 拒管理令牌、管理路由在主服务 404、五类转发头 404、Origin 403、撤销与受控时钟到期 401、四项能力互斥与 `lastActualReturn` 裁剪、跨项目 403 无泄漏、二次凭据脱敏、命令失败环境缺项分析及跨重启自动回环监听与撤销保持。
- 管理 MCP（`0.27.0`）作为 `/management/v1` 前缀下的无状态子入口直接复用 `createMcpHttpHandler` 与同一 `ManagementQueryService`/`PromptDraftService`，继承全部全局门禁而不引入新的会话缓存或持久化状态；`tests/management-mcp.test.ts`（6 项）验证了与 HTTP 的内容/拒绝矩阵、字段防剥离与共享配额、10 工具白名单与公网 13 工具不变、桌面批准前上下文不变及停用/撤销/到期/重启即时生效。
- 启停生命周期与并发保护回归（`0.29.1`）见 `tests/management-lifecycle.test.ts`（4 项）：覆盖端口占用开启失败不落 `managementEnabled: true`（含磁盘 `config.json` 字节断言）且推送失败快照、释放端口后恢复 200/503/复用与关闭释放；`port: 0` 与固定端口并发开启只创建一次 `http.createServer` 且返回同一端口、交错开关按序落定与链中失败不污染后续任务；`close()` 与进行中开启在不同延迟下并发不泄漏监听且关闭后拒绝重开；开机自启在端口占用时记日志降级并保留已保存开启意图、非布尔参数拒绝。
