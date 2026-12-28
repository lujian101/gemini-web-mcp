# ADR 0007：只读活动回放只依据单条历史证据、不恢复权限也不重放操作

- 状态：已接受（accepted）
- 日期：2026-12-24
- 关联：`.scratch/context-and-authorization/spec.md`（「解释权限」「理解原理」与用户故事第 7、8、15 条）、实施票 `18-replay`（前置 `03-reason`、`17-guide`）、ADR 0005、ADR 0006

## 背景与上下文

活动记录自 `v0.15.0` 起保存 `decision`（裁决结论、放行依据 `effect`、浮窗快照 `prompt`、新签发授权 `issued`）与 `execution`（`succeeded` / `failed` / `not_run` / `unknown`），活动详情「判定说明」用 `explainActivity` 把单条记录转成文字说明。通信流程说明图自 `v0.28.0` 起展示一般流程与带观测时间的当前快照状态。规格要求维护者能够按真实历史记录回放单次调用，标出经过、跳过、耗时与失败点，同时明确：

1. 「说明图展示一般流程，运行状态标注观测时间，回放只使用历史证据」——三者不能相互替代；
2. 按当时证据记录免审原因，网页内部行为无法观察时标未知，不能用今天的权限倒推昨天为什么放行或拒绝；
3. 回放本身不能触发工具执行、读取目标文件补内容、修改授权、申请权限或写入活动日志；
4. 复用已有活动记录与脱敏约束，避免另存完整敏感请求副本。

如果回放采用「拿当前 `ProjectStore` / 授权列表 / 项目策略模拟重算一次判定」或「重新调用一次工具看看结果」，一旦用户在两次事件之间收回了限时写入授权、关闭了免确认写入或改了命令策略，重算就会把新权限错套到历史请求上；重跑工具则会直接产生第二次副作用。

## 决策

1. **签名只收单条 `ActivityEntry` 的纯函数、零运行时 import、零 IO、零系统时钟**：
   - 纯映射模块 `src/core/activity-replay.ts` 仅含 `import type { ActivityEntry } from "./projects.js"`，编译后 JS 零 `import`/`require`（测试与构建产物双重核实），不引用 `fs`、`projects.ts`、`mcp-bridge.ts`、`activity-preview.ts` 或 `management-query.ts` 的运行时值。
   - 函数签名为 `buildActivityReplay(entry: ActivityEntry, locale: ResolvedLocale = "zh-CN"): ActivityReplay`（`locale` 仅控制展示语言且带默认值，`buildActivityReplay.length === 1` 保持不变），不接受 `ProjectStore`、当前权限、配置或回调；内部绝不调用 `Date.now()`，时间只取自 `entry.timestamp`、`entry.waitMs`、`entry.durationMs`、`decision` 等历史字段，不修改传入对象（可对深冻结对象安全调用）。
   - 不新增任何回放专用 IPC：活动数据已在 `HubSnapshot.activities` / `ActivityList` 的 `activities` prop 中，回放面板在渲染层同步计算，天然不存在公网、管理 HTTP/MCP 或桌面 IPC 的新增写通道。公网 `/mcp` 非桥接工具保持 13 个不变。
2. **固定七步状态机与 `passed`/`skipped`/`rejected`/`failed`/`unknown` 五态语义，拒绝路径分层定位**：
   - 七步顺序固定：`web_request` → `reach_hub` → `entry_check` → `permission_decision` → `desktop_prompt` → `tool_execution` → `response_return`。
   - `web_request` 恒为 `unknown`（网页内部发起与网页侧确认属 Google 侧内部行为，本机不可观测）；`reach_hub` 恒为 `passed`（本机存在活动记录即证明请求到达本机 HTTP 处理链，但经 Funnel 还是反代/直连及传输耗时标未知）；`response_return` 的 `passed` 仅表示本机产出返回，并在 `unknownNotes` 固定注明 Google 是否收到与模型是否阅读/遵循均未知。
   - 三条拒绝/终止路径在图上落在不同层，互不混淆：`not_decided` 标 `entry_check: failed`（失败点 · 未进入权限裁决）、`permission_decision: skipped`、`desktop_prompt: skipped`；红线 `redline`/`redline_custom` 标 `entry_check: rejected`（拦截点 · 命中红线）、`permission_decision: skipped`（前置红线已否决，未走常规授权匹配）、`desktop_prompt: skipped`；项目/服务/技能策略拒绝（`project_policy`/`mcp_bridge_disabled`/`skill_disabled`）或人工拒绝/超时/`prompt_error` 标 `entry_check: passed`（未被红线拦）、`permission_decision: rejected`、`desktop_prompt` 按浮窗证据判定。注意 `recordAndEmit` 对未显式给 `execution` 的拒绝/拦截记录默认补 `execution: "not_run"`（拒绝/拦截的 `execution` 不是权限 `denied`），回放一律按记录实际 `execution` 字段判执行环节。
3. **浮窗步证据充分才判经过或跳过，其余一律 `unknown`；执行步只信 `execution` 绝不从 `status` 倒推**：
   - `desktop_prompt` 证据 A（`waitMs > 0` 或存在 `decision.prompt` 浮窗快照）→ `passed`（含义为该环节确实发生，**不是审批通过**），`statusLabel` 写明「人工允许 / 人工拒绝 / 等待超时 / 弹窗异常 / 浮窗结果未明确记录」，界面另显示「环节状态」文字标签消除歧义；只读转述 `decision.prompt.timeoutSeconds` 与 `options` 标签，不补不存在的选项，无快照时写入 `unknownNotes`。
   - `desktop_prompt` 证据 B（明确免审/缓存/会话命中来源或前置拦截来源**且** `waitMs === 0`，或无 `decision` 的 `not_decided` 且 `waitMs === 0`）→ `skipped`；旧版缓存代号 `cached` 注明未记录细分授权类型。
   - 证据不足（来源代号指向人工裁决却 `waitMs === 0` 且无快照、`approvalSource` 为空或未知新来源、`waitMs` 缺失/负数/NaN 且无快照等）一律 `status: "unknown"`，绝不默认标 `skipped`；非法 `waitMs` 绝不当作 0。
   - `tool_execution` 严格按 `execution` 映射：`succeeded` → `passed`、`failed` → `failed`（若权限已放行则明确写「失败不在权限环节」，桥接写明上游返回错误或异常；若字段矛盾记入 `unknownNotes`）、`not_run` → `skipped`（区分未放行未执行、`not_decided` 未执行、放行后队列满/取消未发出）、`unknown` → `unknown`（不能当作成功也不能当作未执行）；**`execution === undefined` 一律 `unknown`**，即使 `status: "allowed"` 或 `decision.verdict: "allowed"` 也绝不推断执行成功。
   - 无 `decision` 的旧记录仅在权限步给有限结论：`status: "blocked"`/`denied` → `rejected`（注明未保存 `decision` 范围详情）、`status: "allowed"` → `passed`（注明无范围对象）、`status: "error"` → `unknown`（桥接失败或参数失败都可能是 `error`，不猜权限结论）。`decision === undefined && execution === undefined` 标 `legacySimplified: true` 并显示旧版本提示条。
4. **总 `durationMs` 只进顶层模型，结构上禁止拆到单步**：
   - `ReplayStep` 类型不含 `durationMs` 字段（测试断言每个 step `not.toHaveProperty("durationMs")`），`promptWaitMs` 只允许 `desktop_prompt` 一步设置；总耗时 `totalDurationMs` 与浮窗等待 `promptWaitMs` 仅在顶层（及 `desktop_prompt.detail`/`response_return.detail` 整体参考文案）展示，非负有限数才取值，否则 `null`。
5. **放行依据与 `explainActivity` 同源，输出二次凭据脱敏，无预览不读盘补取**：
   - 回放组件在权限步内嵌「放行依据（与上方判定说明同源）」直接调用既有纯函数 `explainActivity(entry)` 渲染 `headline`（非 `incomplete` 时）与 `lines`，保证与上方详情「判定说明」同函数同文字、永不漂移。
   - 纯函数模块导出 `redactReplayText`（纯字符串正则脱敏，零外部依赖）：键值/JSON 敏感键值、`Bearer` 令牌、`gwm_local_` 管理令牌、`sk-` 前缀密钥、JWT 三段形态、URL 查询参数 `access_token`/`refresh_token`/`token`/`code`/`key` 全部遮罩为 `••••••••`（保留键名与结构），单段文本超过 8 KB 截断并标注；回放模型所有展示文本与 UI 中 `explainActivity` 产出的 `line.text` 统一经 `redactReplayText` 二次脱敏；`metrics` 仅展示白名单键名并脱敏值，防止恶意键名注入界面。
   - 无 `argsPreview`/`responsePreview` 时不读目标文件补内容，模型与界面均明确提示「可能因记录时关闭了内容预览开关、预览为空或请求在返回前结束，回放不会读取磁盘或重新执行来补内容」；历史已保存的脱敏预览照常展示（与 `ActivityList` 行为一致），当前 `recordPayloadPreview === false` 时另加小字提示说明该开关只控制后续记录是否保存预览、不抹除历史已存预览。
6. **只读消费既有 `activity-log.json`，不另存敏感请求副本、不改状态文件清单**：
   - 回放模型不持久化、不写入 `hub-state.json` 或 `activity-log.json`，不新增状态文件，因此 `.gitignore` 与规则源「严禁入库清单」无需变更。
   - 活动列表 `ActivityList` 新增可选 props `recordPayloadPreview`、`onOpenGuide`；`DashboardView` 传入 `snapshot.config.recordPayloadPreview` 与 `() => onGoTab("guide")`，回放面板底部「去指南看一般通信流程图」仅切换页签，与说明图互相导航但不互相替代。

## 未采用的替代方案

- **按当前权限 / 授权列表模拟重算一次判定**：实现上只需传 `ProjectStore` 或快照权限，但撤销或修改策略后重算结论会改变，历史回放失去「当时证据」意义，违反规格「回放只使用历史证据」「三者不能相互替代」。因此从函数签名层面禁止传入任何当前权限来源。
- **通过重新调用工具或桥接来「复现」一次结果**：会重复写文件、执行命令或调用上游产生真实副作用，还可能再次触发审批弹窗，违背只读原则。对桥接超时的历史记录也绝不可重试上游来「确认当时结果」。
- **把 `durationMs` 按经验比例拆分到七步**：传输耗时、网页内部耗时与各子步骤未单独计时，按比例拆分是编造数据，误导排障定位；因此从类型上移除步骤级 `durationMs`，只展示整体总耗时与记录浮窗等待。
- **把证据不足的旧记录浮窗环节默认标为「跳过 · 未弹窗」**：`approvalSource` 未知或 `waitMs` 缺失时既可能弹过也可能没弹，默认跳过会伪造历史事实；统一标 `unknown` 并在 `unknownNotes` 说明证据缺口。
- **后端新增 `replay` IPC 或管理 REST/MCP 回放端点**：活动记录已在渲染层快照与 `ActivityList` props 中，新增通道只会扩大攻击面与权限核对负担，且容易混入当前 `ProjectStore` 状态；纯函数放渲染层计算最小化边界改动，也不触碰公网 `/mcp` 的 13 工具与管理接口 10 工具契约。
- **每次回放把脱敏预览另存一份到独立缓存或文件**：违反「复用已有活动记录与脱敏约束，避免另存完整敏感请求」；只展示记录自身已有的预览字段并二次脱敏即可满足定位需求。

## 后果与验证

- 新增纯模块 `src/core/activity-replay.ts`、回放面板 `renderer/src/ActivityReplayPanel.tsx` 与隔离回归 `tests/activity-replay.test.ts`（6 项：真实 OAuth `/mcp` 写入免审与权限反转不变、命令拒绝与前置策略拦截、真实 stdio 桥接失败与超时未知且上游调用计数不变、0.13–0.17 旧记录与缺失/矛盾字段矩阵、二次凭据脱敏与 8 KB 截断、无预览不读盘 `readFileSync`/`writeFileSync`/`existsSync`/`Date.now` 零调用）；全部使用隔离临时 `stateDir`、`configPath`、`defaultGlobalRoot` 与 `mcpBridgeOptions` 目录，不触碰真实凭据或 Tailscale 隧道。
- 版本升至 `0.29.0`（`package.json` 与 `src/version.ts` 同步）。未新增公网/管理端点或工具、未新增回放 IPC、未新增状态文件、未改 `.gitignore`。
- 离屏验证顺带发现并修复两处既有 `ActivityList` 展示缺陷：`.activity-explain-row` 缺少 `display: contents` 导致含 `prompt.options` 快照的「判定说明」网格 `max-content` 首列膨胀、第二列被压成 0 宽并产生巨大空白与横向滚动；旧记录 `waitMs` 缺失时列表行徽标显示 `undefinedms`（现仅对有限数值拼接等待毫秒）。
