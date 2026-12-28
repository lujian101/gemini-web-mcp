import path from "node:path";
import type { ProjectRecord, RepoGuideContent } from "./projects.js";
import { getScopeGroupKey, type McpBridgeManager, type McpBridgeScope } from "./mcp-bridge.js";
import type { SkillItem } from "./skills.js";
import type { RuntimeEnvironmentContext } from "./runtime-environment.js";
import type { ToolchainContext } from "./toolchain.js";
import {
  CONTEXT_ANCHOR_ORDER,
  isPromptModuleApplicable,
  truncatePromptModuleText,
  type PromptModule,
} from "./prompt-modules.js";

export type ContextScopeKind = "global" | "project" | "directory";

export type ContextSectionKind =
  | "global_prompt"
  | "project_identity"
  | "directory_identity"
  | "project_prompt"
  | "prompt_module"
  | "file_copy"
  | "file_reference"
  | "repo_guide"
  | "skill_index"
  | "bridge_summary"
  | "runtime_environment"
  | "toolchain";

/** 章节内容性质：人工编写的规范/建议、本机探测或配置事实、当前范围标识。 */
export type ContextSectionNature = "human_rule" | "system_fact" | "context_target";

export interface ContextTruncationMetadata {
  unit: "bytes" | "chars";
  file: string;
  sourcePath?: string;
  limitBytes?: number;
  originalBytes?: number;
  keptBytes?: number;
  omittedBytes?: number;
  limitChars?: number;
  originalChars?: number;
  keptChars?: number;
  omittedChars?: number;
  /** 1-based line in the original content where the read cap stopped. */
  cutAtLine: number | null;
}

export interface ContextAssemblySection {
  order: number;
  kind: ContextSectionKind;
  label: string;
  source: string;
  nature: ContextSectionNature;
  sourcePath?: string;
  moduleId?: string;
  /** 结构化展示元数据：中文 label/source 面向 MCP 协议保持不变，桌面预览据此按当前语言重组文案。 */
  meta?: ContextSectionMeta;
  /** Exact text included in mergedText for this section, heading included. */
  text: string;
  truncation?: ContextTruncationMetadata;
}

export interface ContextSectionMeta {
  projectName?: string;
  guideFile?: string;
  guideTruncated?: boolean;
  guideLimitBytes?: number;
  moduleSourceKind?: "global_prompt" | "project_prompt" | "file_copy" | "file_reference" | "custom";
  moduleSourcePath?: string | null;
  moduleSectionCount?: number | null;
  /** 模块标题为空时回落的核心生成默认标题；预览据此本地化，用户自写标题不受影响。 */
  moduleTitleIsDefault?: boolean;
  scope?: ContextScopeKind;
  bridgeHasProject?: boolean;
}

export interface ContextAssembly {
  sections: ContextAssemblySection[];
  /** Byte-for-byte the text load_project_context returns in mergedText. */
  mergedText: string;
}

export interface ContextAssemblyInput {
  scope: ContextScopeKind;
  project?: Pick<ProjectRecord, "id" | "name" | "rootPath">;
  /** Target directory for ordinary directory scope (or when no project matched). */
  directoryPath?: string;
  /** 全部规范模块；作用范围与启停过滤在本函数内统一完成。 */
  promptModules: readonly PromptModule[];
  repoGuides: readonly RepoGuideContent[];
  skills: readonly SkillItem[];
  mcpBridge?: McpBridgeManager;
  /** Project whose project-scoped bridge servers are visible; absent for global/directory. */
  bridgeProject?: Pick<ProjectRecord, "rootPath">;
  runtimeEnvironment: RuntimeEnvironmentContext | null;
  toolchain: ToolchainContext | null;
}

function normalizePathKey(p: string): string {
  const cleaned = path.resolve(p).replace(/[\\/]+$/, "");
  return process.platform === "win32" || process.platform === "darwin"
    ? cleaned.toLowerCase()
    : cleaned;
}

export function summarizeSkill(skill: SkillItem) {
  return {
    key: skill.key,
    name: skill.name,
    dirName: skill.dirName,
    description: skill.description,
    scope: skill.scope,
    projectName: skill.projectName,
    rootDir: skill.rootDir,
    path: skill.path,
    realPath: skill.realPath,
    filePath: skill.filePath,
    isSymlinkOrJunction: skill.isSymlinkOrJunction,
  };
}

interface SkillIndexGroup {
  scope: SkillItem["scope"];
  rootOrderKey: string;
  isHostedGroup: boolean;
  header: string;
  lines: string[];
}

export function buildSkillIndexSection(skills: readonly SkillItem[]): string | null {
  if (skills.length === 0) return null;

  const groups = new Map<string, SkillIndexGroup>();
  const groupOrder: string[] = [];

  for (const skill of skills) {
    const scopePart =
      skill.scope === "global"
        ? "global"
        : `project:${skill.projectId ?? skill.projectName ?? ""}`;
    const rootKey = normalizePathKey(skill.rootDir);
    const rootOrderKey = `${scopePart}|${rootKey}`;
    const realParent = path.dirname(skill.realPath);
    const realBase = path.basename(skill.realPath);
    const isDifferentRealPath = normalizePathKey(skill.realPath) !== normalizePathKey(skill.path);
    const isHostedElsewhereSameDir =
      isDifferentRealPath &&
      normalizePathKey(realBase) === normalizePathKey(skill.dirName) &&
      normalizePathKey(realParent) !== rootKey;
    const isRenamedLink = isDifferentRealPath && !isHostedElsewhereSameDir;

    const projectLabel = skill.projectName ?? skill.projectId ?? "未知项目";
    const groupPrefix =
      skill.scope === "global" ? "全局技能" : `项目「${projectLabel}」技能`;

    const groupKey = isHostedElsewhereSameDir
      ? `${rootOrderKey}|hosted|${normalizePathKey(realParent)}`
      : `${rootOrderKey}|direct`;

    let group = groups.get(groupKey);
    if (!group) {
      const header = isHostedElsewhereSameDir
        ? `- ${groupPrefix}（扫描目录：\`${skill.rootDir}\`，实际托管：\`${realParent}\`）`
        : `- ${groupPrefix}（扫描目录：\`${skill.rootDir}\`）`;
      group = {
        scope: skill.scope,
        rootOrderKey,
        isHostedGroup: isHostedElsewhereSameDir,
        header,
        lines: [],
      };
      groups.set(groupKey, group);
      groupOrder.push(groupKey);
    }

    const notes: string[] = [];
    if (skill.dirName !== skill.name) {
      notes.push(`目录：\`${skill.dirName}\``);
    }
    if (isRenamedLink) {
      notes.push(`实际目录：\`${skill.realPath}\``);
    }
    if (skill.skillFileName !== "SKILL.md") {
      notes.push(`入口：\`${skill.skillFileName}\``);
    }

    const meta = notes.length > 0 ? `（${notes.join("，")}）` : "";
    const desc = skill.description.trim() || "（暂无描述）";
    group.lines.push(`  - ${skill.name}${meta}：${desc}`);
  }

  // Keep deterministic order: global before project, and direct entries before hosted junction groups
  // under the same scan root, preserving first-seen order otherwise.
  const orderedGroups = groupOrder
    .map((key, index) => ({ group: groups.get(key)!, index }))
    .sort((a, b) => {
      if (a.group.scope !== b.group.scope) {
        return a.group.scope === "global" ? -1 : 1;
      }
      if (a.group.rootOrderKey === b.group.rootOrderKey && a.group.isHostedGroup !== b.group.isHostedGroup) {
        return a.group.isHostedGroup ? 1 : -1;
      }
      return a.index - b.index;
    })
    .map(({ group }) => group);

  const bodyLines: string[] = [];
  for (const group of orderedGroups) {
    bodyLines.push(group.header, ...group.lines);
  }

  return [
    "## 已启用本地技能索引（按需使用 read_skill 读取详情）",
    `技能位置说明：各技能正文默认位于 \`<对应目录>${path.sep}<目录名>${path.sep}SKILL.md\`（若条目中注明 \`目录\`、\`入口\` 或 \`实际目录\`，以注明为准）。`,
    ...bodyLines,
    "> 以上仅为已启用技能的名称、目录位置与一句话简介；需要执行某个技能时，请优先调用 read_skill（传入 name，可选 project 与 relativePath）按需读取完整说明或附属文件，不要凭名称猜测正文；如需访问或执行技能目录下的脚本与文件，请按上述扫描目录或实际托管目录定位。",
  ].join("\n");
}

export const BRIDGE_STATUS_LABEL: Record<string, string> = {
  connected: "已连接",
  connecting: "连接中",
  stopped: "未连接",
  error: "异常",
};

export function visibleInProject(
  scope?: McpBridgeScope,
  project?: Pick<ProjectRecord, "rootPath">
): boolean {
  return (
    scope?.kind !== "project" ||
    (!!project &&
      getScopeGroupKey(scope) === getScopeGroupKey({ kind: "project", root: project.rootPath }))
  );
}

export function buildMcpBridgeSummarySection(
  mcpBridge?: McpBridgeManager,
  project?: Pick<ProjectRecord, "rootPath">
): string | null {
  if (!mcpBridge) return null;
  const enabledServers = mcpBridge
    .getSnapshot()
    .servers.filter((server) => server.enabled && visibleInProject(server.scope, project));
  if (enabledServers.length === 0) return null;
  const lines = enabledServers.map((server) => {
    const status = BRIDGE_STATUS_LABEL[server.status] ?? server.status;
    const flatNote =
      server.scope?.kind === "project"
        ? "，项目专用，列出和调用时必须传 projectContext"
        : server.exposeFlat
          ? "，已平铺暴露顶层工具 mcp__<id>__<tool>"
          : "";
    return `- ${server.name}（id: ${server.id}，协议: ${server.transport}，状态: ${status}，工具数: ${server.tools.length}${flatNote}）`;
  });
  return [
    "## 已启用本地桥接 MCP 摘要",
    ...lines,
    "> 可通过 list_bridged_tools 按需查看桥接工具清单与参数 JSON Schema，再调用 call_bridged_tool（或已平铺暴露的 mcp__<id>__<tool> 工具）执行；调用将按各服务审批策略进行只读放行或桌面弹窗确认。",
  ].join("\n");
}

function skillSourceLabel(input: ContextAssemblyInput): string {
  if (input.scope === "global") return "已启用且允许模型主动调用的技能（全局与各项目）";
  if (!input.project) return "已启用且允许模型主动调用的全局技能（不含项目专属技能）";
  return "已启用且允许模型主动调用的技能（全局与本项目）";
}

function bridgeSourceLabel(input: ContextAssemblyInput): string {
  return input.bridgeProject ? "全局桥接服务与本项目桥接服务" : "全局桥接服务";
}

/**
 * Single source of truth for load_project_context's merged text. Both the live MCP
 * tool and the desktop preview call this function with the same inputs, so section
 * order, headings, separators, module limits and truncation notices never drift apart.
 */
export function assembleContext(input: ContextAssemblyInput): ContextAssembly {
  const ordered: Array<{ sortOrder: number; section: Omit<ContextAssemblySection, "order"> }> = [];
  const push = (sortOrder: number, section: Omit<ContextAssemblySection, "order">) => {
    ordered.push({ sortOrder, section });
  };

  const sortedModules = input.promptModules
    .map((module, index) => ({ module, index }))
    .sort((a, b) => a.module.order - b.module.order || a.index - b.index);

  for (const { module } of sortedModules) {
    if (!isPromptModuleApplicable(module, input.scope, input.project?.id)) continue;
    const body = module.content.trim();
    if (!body) continue;
    const cut = truncatePromptModuleText(body, module.maxChars);
    const defaultTitle =
      module.sourceKind === "global_prompt"
        ? "全局提示词"
        : module.sourceKind === "project_prompt"
          ? "项目专属提示词"
          : module.title;
    const heading = module.title.trim() || defaultTitle;
    const kind: ContextSectionKind =
      module.sourceKind === "global_prompt"
        ? "global_prompt"
        : module.sourceKind === "project_prompt"
          ? "project_prompt"
          : module.sourceKind === "file_copy"
            ? "file_copy"
            : module.sourceKind === "file_reference"
              ? "file_reference"
              : "prompt_module";
    const source =
      module.sourceKind === "global_prompt"
        ? "桌面全局提示词（hub-state.json）"
        : module.sourceKind === "project_prompt"
          ? input.project
            ? `项目「${input.project.name}」专属提示词`
            : "项目专属提示词"
          : module.sourceKind === "file_copy"
            ? module.sectionSelection
              ? `独立规范副本（复制自 ${module.source?.selectedPath ?? "未知来源"}，仅复用所选 ${module.sectionSelection.selectors.length} 个章节）`
              : `独立规范副本（复制自 ${module.source?.selectedPath ?? "未知来源"}，独立维护）`
            : module.sourceKind === "file_reference"
              ? module.sectionSelection
                ? `受控文件引用（来源 ${module.source?.selectedPath ?? "未知来源"}，仅发送所选 ${module.sectionSelection.selectors.length} 个章节的获批内容）`
                : `受控文件引用（来源 ${module.source?.selectedPath ?? "未知来源"}，仅发送获批版本）`
              : `自定义规范模块「${module.title}」（hub-state.json）`;
    push(module.order, {
      kind,
      label: heading,
      source,
      nature: "human_rule",
      ...(module.source ? { sourcePath: module.source.selectedPath } : {}),
      moduleId: module.id,
      meta: {
        ...(input.project ? { projectName: input.project.name } : {}),
        moduleSourceKind: module.sourceKind,
        moduleSourcePath: module.source?.selectedPath ?? null,
        moduleSectionCount: module.sectionSelection ? module.sectionSelection.selectors.length : null,
        moduleTitleIsDefault: !module.title.trim(),
      },
      text: cut.truncated
        ? `## ${heading}（已按模块上限截断）\n${cut.keptText}\n\n> 本模块原正文 ${cut.originalChars} 字符，按模块上限 ${module.maxChars} 字符截断，省略 ${cut.omittedChars} 字符。`
        : `## ${heading}\n${body}`,
      ...(cut.truncated
        ? {
            truncation: {
              unit: "chars" as const,
              file: heading,
              limitChars: module.maxChars ?? undefined,
              originalChars: cut.originalChars,
              keptChars: cut.keptChars,
              omittedChars: cut.omittedChars,
              cutAtLine: cut.cutAtLine,
            },
          }
        : {}),
    });
  }

  if (input.project) {
    push(CONTEXT_ANCHOR_ORDER.identity, {
      kind: "project_identity",
      label: "当前项目",
      source: `已登记项目「${input.project.name}」`,
      nature: "context_target",
      sourcePath: input.project.rootPath,
      meta: { projectName: input.project.name },
      text: `## 当前项目\n名称: ${input.project.name}\n路径: ${input.project.rootPath}`,
    });
  } else if (input.directoryPath) {
    push(CONTEXT_ANCHOR_ORDER.identity, {
      kind: "directory_identity",
      label: "当前目录",
      source: "输入的本地目录路径",
      nature: "context_target",
      sourcePath: input.directoryPath,
      meta: { scope: "directory" },
      text: `## 当前目录\n路径: ${input.directoryPath}`,
    });
  }

  const guideRoot = input.project?.rootPath ?? input.directoryPath;
  for (const guide of input.repoGuides) {
    const sourcePath = guideRoot ? path.join(guideRoot, guide.file) : guide.file;
    push(CONTEXT_ANCHOR_ORDER.repoGuides, {
      kind: "repo_guide",
      label: `仓库规范文件 ${guide.file}`,
      source: `${guide.file}${guide.truncated ? `（超过 ${guide.limitBytes} 字节上限，已截断）` : ""}`,
      nature: "human_rule",
      sourcePath,
      meta: {
        guideFile: guide.file,
        guideTruncated: guide.truncated,
        guideLimitBytes: guide.limitBytes,
      },
      text: `## 仓库规范文件 (${guide.file}${guide.truncated ? "，已截断" : ""})\n${guide.content}`,
      ...(guide.truncated
        ? {
            truncation: {
              unit: "bytes" as const,
              file: guide.file,
              sourcePath,
              limitBytes: guide.limitBytes,
              originalBytes: guide.originalBytes,
              keptBytes: guide.keptBytes,
              omittedBytes: Math.max(0, guide.originalBytes - guide.keptBytes),
              cutAtLine: guide.cutAtLine,
            },
          }
        : {}),
    });
  }

  const skillSection = buildSkillIndexSection(input.skills);
  if (skillSection) {
    push(CONTEXT_ANCHOR_ORDER.skillIndex, {
      kind: "skill_index",
      label: "已启用本地技能索引",
      source: skillSourceLabel(input),
      nature: "system_fact",
      meta: { scope: input.scope },
      text: skillSection,
    });
  }

  const bridgeSection = buildMcpBridgeSummarySection(input.mcpBridge, input.bridgeProject);
  if (bridgeSection) {
    push(CONTEXT_ANCHOR_ORDER.bridgeSummary, {
      kind: "bridge_summary",
      label: "已启用本地桥接 MCP 摘要",
      source: bridgeSourceLabel(input),
      nature: "system_fact",
      meta: { scope: input.scope, bridgeHasProject: Boolean(input.bridgeProject) },
      text: bridgeSection,
    });
  }

  if (input.runtimeEnvironment) {
    push(CONTEXT_ANCHOR_ORDER.runtimeEnvironment, {
      kind: "runtime_environment",
      label: "本机执行环境摘要",
      source: "本机执行环境探测事实（按「安全与权限」页勾选字段）",
      nature: "system_fact",
      text: input.runtimeEnvironment.sectionText,
    });
  }

  if (input.toolchain) {
    push(CONTEXT_ANCHOR_ORDER.toolchain, {
      kind: "toolchain",
      label: "本机开发工具版本",
      source: "开发工具探测事实与人工建议（按「安全与权限」页勾选）",
      nature: "system_fact",
      text: input.toolchain.sectionText,
    });
  }

  const sections: ContextAssemblySection[] = ordered
    .map((entry, index) => ({ ...entry, index }))
    .sort((a, b) => a.sortOrder - b.sortOrder || a.index - b.index)
    .map(({ section }, index) => ({ ...section, order: index + 1 }));

  return {
    sections,
    mergedText: sections.map((section) => section.text).join("\n\n"),
  };
}
