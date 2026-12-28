# ADR 0006：桌面独立批准发布、append-only 版本历史与只恢复正文的回滚边界

- 状态：已接受（accepted）
- 日期：2026-12-24
- 关联：`.scratch/context-and-authorization/spec.md`「开放管理」、实施票 `14-draft`、`15-publish` 与后续 `16-local-mcp`、ADR 0005

## 背景

0.25.0 开放了管理身份提交规范草稿（`drafts:propose`）并在桌面展示差异、拒绝与删除，但生效正文尚未打通「批准 → 落模块 → 可恢复」闭环。若直接把草稿服务里的 `markPublishedOnDesktop` 单独暴露给外部，或把发布/回滚挂到管理 HTTP 端口，会出现三类风险：

1. 提交草稿的本机助手自行批准持久变更，或按自己令牌身份记名批准，违反「提议与发布分权」；
2. 过期草稿（基线 `revision` 或范围指纹已变化）直接按提议覆盖，吞掉桌面维护者刚写入的并行修改，或在目标范围被改宽后跟随扩权；
3. 把回滚理解为「恢复整份配置/权限快照」，导致回滚正文时顺带恢复事后已撤销的文件访问/写入许可、重新启用已停用模块或复活已删除模块；
4. 模块状态（`hub-state.json`）、草稿状态（`management-drafts.json`）与版本历史（`prompt-versions.json`）分属不同文件，写入中途抛错可能留下「草稿仍 pending 但模块已改」或「模块已改但无历史可回滚」的半成品状态。

## 决定

1. **发布、基线重比对与回滚仅走桌面主进程 IPC，分权不开放给任何管理身份**：
   - 桌面批准（`hub:approve-prompt-draft`）、重比对（`hub:rebase-prompt-draft` / `hub:preview-prompt-draft-rebase`）、回滚（`hub:rollback-prompt-version`）和版本详情（`hub:get-prompt-version-detail`）只在 Electron `main.ts` 的 `ipcMain.handle` 注册，调用 `HubService` 对应桌面方法；操作者标签由主进程固定注入 `"桌面维护者"`（经去控制字符、`redactManagementText` 与 ≤40 字符限制），绝不从管理 HTTP 请求体或管理令牌身份产生。
   - 管理 Express 应用不注册任何 `publish`/`approve`/`rollback`/`restore` 路由，未匹配管理路径统一返回 JSON 404；管理 HTTP `/context`、`/modules` 不返回版本历史快照字段与旧版本正文快照。
   - 公网 `/mcp` 不注册任何发布/回滚/草稿管理工具（非桥接工具保持 13 个）。自 `0.27.0` 起已实现的管理 MCP（`/management/v1/mcp`）同样只复用 `ManagementQueryService` 与草稿提议/查询/撤回服务方法，固定 10 个工具，不调用 `HubService` 的桌面发布/回滚方法，也不提供批准、发布、回滚或基线重比对工具（桌面拒绝草稿同样仅属桌面 IPC）。
2. **过期强制重新比对 + rebase 锁死作用范围防跟随扩权**：
   - 批准在同步临界区（无 `await`）内检查 `status === "pending"` 与实时 `freshness.fresh === true`，并核对可选 `expectedCurrentRevision`（界面传入点击时看到的当前 `revision`），不符一律返回 `draft_stale` 且不写模块，草稿保持 `pending`。
   - rebase 只把草稿基线字段（`baseContent`/`baseFields`/`baseRevision`/`baseScopeFingerprint`）更新为当前生效值并重算 `diff`/`fieldChanges`；提议正文与展示字段保持提议者原值，`scope`/`projectId` 锁死草稿原目标。目标已删除或当前作用范围与草稿锁定值不一致时拒绝 rebase（`module_deleted`/`scope_changed`），防止维护者一次确认顺带让草稿覆盖已扩权目标。rebase 只写 `management-drafts.json`，绝不改生效模块正文，并记录 `rebasedAt`/`rebasedBy`/`rebaseHistory` 与脱敏备注。
   - 应用到模块时，`existing_module` 只传 `title`/`content`/`enabled`/`order`/`maxChars` 给 `ProjectStore.updatePromptModule`，`scope`/`projectId`/`source`/`sourceKind`/`sectionSelection` 保持现状；`new_module` 通过 `addPromptModule` 建 `custom` 模块（禁止 `global`），新 ID 记入 `appliedModuleId` 与版本历史。
3. **append-only 版本历史只存正文快照，回滚只恢复 `content` 文本**：
   - 版本历史持久化于独立的 `prompt-versions.json`（`version: 1`、`writeFileAtomic` `mode: 0600`），保存前后正文与 SHA-256、`revisionBefore`/`revisionAfter`、动作、脱敏操作者与说明（≤500 字符）；加载时重算哈希，损坏或篡改条目直接跳过。`nextSequence` 持久化单调递增，历史上限 200 条超限只淘汰最早条目而不重置计数器。
   - 快照绝不包含 `directoryGrants`、`readMode`/`writeMode`/`commandMode`、临时写入许可、来源路径绑定或任何令牌/Cookie 字段。
   - 回滚指定 `versionId` 时，仅把该版本记录的 `contentAfter` 作为 `content` 传给 `updatePromptModule`：不恢复 `enabled`（当前停用则保持停用并返回 `keptDisabled: true` 与「模块当前处于停用状态，正文已回滚但未自动重新启用」提示）、不改 `scope`/`projectId`/`order`/`maxChars`/`source`、绝不触碰任何目录授权与临时写入/桥接放行；目标模块已删除返回 `module_deleted` 且不重建模块；当前正文已与目标一致返回 `no_content_change` 不写空历史。
   - 回滚成功追加一条 `action: "rollback"` 新记录（`rollbackOfVersionId` 指向被恢复版本），原发布记录不删不改，已发布草稿保持 `published` 不重置为 `pending`。
4. **三文件同步事务 + 快照补偿恢复**：发布前集中完成所有前置校验并捕获三份存储的深拷贝快照（`ProjectStore.capturePromptModulesSnapshot`、`PromptVersionStore.captureSnapshot`、`PromptDraftService.captureRecordsSnapshot`）；随后在单一同步临界区按「模块写入 → 版本历史追加 → 草稿标记 published」顺序执行。任一步抛错时逐项独立 `try/catch` 执行补偿（草稿先恢复内存 Map 再写盘、版本存储先恢复 `records` 与 `nextSequence` 再写盘、模块经 `restorePromptModulesSnapshot` 恢复内存并由 `ProjectStore.save()` 同步旧 `globalPrompt`/`projectPrompt` 镜像后写回 `hub-state.json`），补偿完成统一广播一次 `state-changed`，并向调用方返回脱敏后的 `publish_transaction_failed`/`rollback_transaction_failed` 错误。回滚同理补偿模块与版本两份状态。
5. **审计文本统一脱敏与轻量快照契约**：草稿 `rationale`、拒绝 `note`、发布/回滚说明与 `actorLabel` 在落盘前统一经 `redactManagementText` 脱敏（版本记录加载时也二次脱敏防御手工改文件）。`HubSnapshot` 只携带轻量 `promptVersionSummaries`（不含全文快照），版本前后差异与回滚预览差异通过详情 IPC 按需返回。

## 未采用的替代方案

- **把发布/回滚做成管理 API 的第六项能力（如 `drafts:publish`）**：一旦授予本机助手即把「独立确认」退化为凭据权限，远程提示注入或凭据泄漏即可持久篡改后续所有会话上下文，违反规格「发布须经独立确认」。
- **把版本快照连同 `enabled`/`scope`/`directoryGrants` 一起恢复**：实现看似「完整回滚」，但授权在两次发布之间可能被有意撤销或停用，恢复权限等于用旧快照覆盖新安全决定；回滚职责收敛为恢复已审阅正文，权限与启停由授权中心和模块开关各自负责。
- **跨文件事务用异步 SQLite 或多文件锁服务**：项目当前无 SQLite 原生依赖，而 Electron 主进程 JS 单线程 + 原子文件写入（`writeFileAtomic`）已能在同步临界区内消除并发交错，配合内存优先的快照补偿即可覆盖写入抛错路径，无需引入重型事务运行时。
- **回滚时把已发布草稿重置回 `pending` 以便重发**：会让同一份已发布草稿在列表里再次出现「批准」按钮，容易误操作重复发布；保持 `published` 并通过 `publishVersionId` / `rollbackOfVersionId` 关联版本历史更清晰。

## 后果与验证

- 状态目录新增 `prompt-versions.json`（`mode: 0600`），已加入 `.gitignore`、规则严禁入库清单与 `GLOSSARY.md` 状态文件表。
- 修复了 0.25.0 草稿重载归一化误查 `raw.changes`（实际字段为 `proposedChanges`）导致草稿跨重启被跳过的缺陷。
- `tests/prompt-publish.test.ts`（8 项）覆盖项目隔离的真实 `/mcp` 生效、同基线竞争与 rebase 边界、管理/公网 404/401 与 13 工具清单、回滚不恢复已撤销写入/读取许可与停用保持、已删除模块不重建、凭据不进入落盘/快照/详情、故障注入补偿与重试、跨重启持久化与 200 条上限；离屏 Electron 用真实 preload 与渲染包完成点选发布、重比对、详情展开与回滚确认并截图核对。
- `0.27.0` 落地管理 MCP（`/management/v1/mcp`）后，`tests/management-mcp.test.ts` 进一步核对管理 MCP 工具清单精确等于 10 个只读/草稿工具、原始 JSON-RPC 调用批准/发布/回滚/重比对/拒绝工具均返回不存在错误且草稿仍 `pending`、版本历史文件不生成、公网 `/mcp` 仍为原 13 个非桥接工具；离屏 Electron 经真实 UI 签发 `drafts:propose` 令牌验证其提交草稿成功但不能读环境、停用开关立即令 MCP 请求返回 503。
