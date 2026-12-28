import fs from "node:fs";
import path from "node:path";
import { DEFAULT_HOST, DEFAULT_PORT, isLoopbackHost, writeFileAtomic } from "../config.js";
import {
  RUNTIME_ENVIRONMENT_FIELD_IDS,
  normalizeRuntimeEnvironmentFields,
  type RuntimeEnvironmentFieldId,
} from "./runtime-environment.js";
import {
  normalizeToolchainSuggestions,
  normalizeToolchainTools,
  type ToolchainSuggestionMap,
  type ToolchainToolId,
} from "./toolchain.js";
import {
  DEFAULT_LOCALE_PREFERENCE,
  normalizeLocalePreference,
  type LocalePreference,
} from "./i18n.js";
import { UserFacingError } from "./user-facing-errors.js";

export type DomainMode = "tailscale-auto" | "custom";

export interface UserConfig {
  version: 2;
  host: string;
  port: number;
  domainMode: DomainMode;
  customPublicUrl: string;
  approvalTimeoutSeconds: number;
  writeGrantMinutes: number;
  pairingTtlMinutes: number;
  launchAtLogin: boolean;
  /** 调试模式：开启渲染层 CDP 与主进程 inspector 端口，重启后生效。 */
  debugMode: boolean;
  /** 是否在活动流水中记录脱敏参数与返回内容预览（默认开启，仅存本机状态目录）。 */
  recordPayloadPreview: boolean;
  /** 通过 load_project_context 提供给模型的本机执行环境字段（默认全部启用）。 */
  runtimeEnvironmentFields: RuntimeEnvironmentFieldId[];
  /** 按需提供给模型的开发工具版本（默认全部关闭）。 */
  toolchainTools: ToolchainToolId[];
  /** 开发工具的人工建议；与探测事实分开返回，不覆盖探测结果。 */
  toolchainSuggestions: ToolchainSuggestionMap;
  /** 本机管理入口开关（默认关闭；开启后仅绑定 127.0.0.1 独立管理端口，不挂公网转发）。 */
  managementEnabled: boolean;
  /** 本机管理接口监听端口（仅 127.0.0.1，与公网承接 hub.port 分离）。 */
  managementPort: number;
  /** 界面语言偏好：跟随系统、简体中文或英文；非法值回退为跟随系统。 */
  locale: LocalePreference;
}

export type UserConfigPatch = Partial<Omit<UserConfig, "version">>;

// v1 默认审批等待 50 秒，远超 Gemini Web 客户端约 20 秒的调用 deadline，
// 未确认前客户端必然硬超时；v2 起默认收紧到 15 秒。
const LEGACY_V1_DEFAULT_APPROVAL_TIMEOUT_SECONDS = 50;

export const DEFAULT_USER_CONFIG: UserConfig = {
  version: 2,
  host: DEFAULT_HOST,
  port: DEFAULT_PORT,
  domainMode: "tailscale-auto",
  customPublicUrl: "",
  approvalTimeoutSeconds: 15,
  writeGrantMinutes: 30,
  pairingTtlMinutes: 2,
  launchAtLogin: false,
  debugMode: false,
  recordPayloadPreview: true,
  runtimeEnvironmentFields: [...RUNTIME_ENVIRONMENT_FIELD_IDS],
  toolchainTools: [],
  toolchainSuggestions: {},
  managementEnabled: false,
  managementPort: 48730,
  locale: DEFAULT_LOCALE_PREFERENCE,
};

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function normalizePublicUrlInput(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const parsed = new URL(withScheme);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new UserFacingError(
      "config.invalidProtocol",
      "公网域名必须使用 https:// 或 http:// 协议"
    );
  }
  return parsed.origin;
}

export class UserConfigStore {
  private readonly filePath: string;
  private config: UserConfig;

  constructor(stateDir: string, configPathOverride?: string) {
    const envPath = process.env.GEMINI_MCP_CONFIG?.trim();
    this.filePath = configPathOverride
      ? path.resolve(configPathOverride)
      : envPath
        ? path.resolve(envPath)
        : path.join(stateDir, "config.json");
    this.config = this.load();
  }

  getConfigPath(): string {
    return this.filePath;
  }

  get(): UserConfig {
    return { ...this.config };
  }

  update(patch: UserConfigPatch): UserConfig {
    const next: UserConfig = { ...this.config };

    if (typeof patch.host === "string" && patch.host.trim()) {
      const candidate = patch.host.trim();
      if (!isLoopbackHost(candidate)) {
        throw new UserFacingError(
          "config.loopbackOnly",
          "出于安全规范，服务端只允许绑定回环地址（127.0.0.1 / ::1 / localhost）"
        );
      }
      next.host = candidate;
    }

    if (patch.port !== undefined) {
      next.port = clampInt(patch.port, next.port, 1024, 65535);
    }

    if (patch.domainMode === "tailscale-auto" || patch.domainMode === "custom") {
      next.domainMode = patch.domainMode;
    }

    if (typeof patch.customPublicUrl === "string") {
      next.customPublicUrl = normalizePublicUrlInput(patch.customPublicUrl);
    }

    if (next.domainMode === "custom" && !next.customPublicUrl) {
      throw new UserFacingError(
        "config.customUrlRequired",
        "切换到自定义公网域名模式时，必须填写有效的公网域名地址"
      );
    }

    if (patch.approvalTimeoutSeconds !== undefined) {
      next.approvalTimeoutSeconds = clampInt(
        patch.approvalTimeoutSeconds,
        next.approvalTimeoutSeconds,
        15,
        120
      );
    }

    if (patch.writeGrantMinutes !== undefined) {
      next.writeGrantMinutes = clampInt(patch.writeGrantMinutes, next.writeGrantMinutes, 1, 240);
    }

    if (patch.pairingTtlMinutes !== undefined) {
      next.pairingTtlMinutes = clampInt(patch.pairingTtlMinutes, next.pairingTtlMinutes, 1, 30);
    }

    if (typeof patch.launchAtLogin === "boolean") {
      next.launchAtLogin = patch.launchAtLogin;
    }

    if (typeof patch.debugMode === "boolean") {
      next.debugMode = patch.debugMode;
    }

    if (typeof patch.recordPayloadPreview === "boolean") {
      next.recordPayloadPreview = patch.recordPayloadPreview;
    }

    if (Array.isArray(patch.runtimeEnvironmentFields)) {
      next.runtimeEnvironmentFields =
        normalizeRuntimeEnvironmentFields(patch.runtimeEnvironmentFields) ?? [];
    }

    if (Array.isArray(patch.toolchainTools)) {
      next.toolchainTools = normalizeToolchainTools(patch.toolchainTools) ?? [];
    }

    if (patch.toolchainSuggestions !== undefined) {
      const normalized = normalizeToolchainSuggestions(patch.toolchainSuggestions);
      const now = Date.now();
      const merged: ToolchainSuggestionMap = {};
      for (const id of Object.keys(normalized) as ToolchainToolId[]) {
        const entry = normalized[id]!;
        const previous = next.toolchainSuggestions[id];
        merged[id] = {
          text: entry.text,
          updatedAt: previous && previous.text === entry.text ? previous.updatedAt : now,
        };
      }
      next.toolchainSuggestions = merged;
    }

    if (typeof patch.managementEnabled === "boolean") {
      next.managementEnabled = patch.managementEnabled;
    }

    if (patch.managementPort !== undefined) {
      next.managementPort = clampInt(patch.managementPort, next.managementPort, 1024, 65535);
    }

    if (patch.locale !== undefined) {
      next.locale = normalizeLocalePreference(patch.locale);
    }

    this.config = next;
    this.save();
    return this.get();
  }

  private load(): UserConfig {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, "utf8");
        const parsed = JSON.parse(raw) as Omit<Partial<UserConfig>, "version"> & {
          version?: unknown;
        };
        if (parsed.version === 1 || parsed.version === 2) {
          const host =
            typeof parsed.host === "string" && isLoopbackHost(parsed.host.trim())
              ? parsed.host.trim()
              : DEFAULT_USER_CONFIG.host;
          let customPublicUrl = "";
          if (typeof parsed.customPublicUrl === "string" && parsed.customPublicUrl.trim()) {
            try {
              customPublicUrl = normalizePublicUrlInput(parsed.customPublicUrl);
            } catch {
              customPublicUrl = "";
            }
          }
          const domainMode: DomainMode =
            parsed.domainMode === "custom" && customPublicUrl ? "custom" : "tailscale-auto";
          let approvalTimeoutSeconds = clampInt(
            parsed.approvalTimeoutSeconds,
            DEFAULT_USER_CONFIG.approvalTimeoutSeconds,
            15,
            120
          );
          // v1 -> v2 一次性迁移：仍是旧默认 50 秒的配置收紧为新默认，
          // 用户显式设置过的其他值保持不变。
          if (
            parsed.version === 1 &&
            approvalTimeoutSeconds === LEGACY_V1_DEFAULT_APPROVAL_TIMEOUT_SECONDS
          ) {
            approvalTimeoutSeconds = DEFAULT_USER_CONFIG.approvalTimeoutSeconds;
          }
          return {
            version: 2,
            host,
            port: clampInt(parsed.port, DEFAULT_USER_CONFIG.port, 1024, 65535),
            domainMode,
            customPublicUrl,
            approvalTimeoutSeconds,
            writeGrantMinutes: clampInt(
              parsed.writeGrantMinutes,
              DEFAULT_USER_CONFIG.writeGrantMinutes,
              1,
              240
            ),
            pairingTtlMinutes: clampInt(
              parsed.pairingTtlMinutes,
              DEFAULT_USER_CONFIG.pairingTtlMinutes,
              1,
              30
            ),
            launchAtLogin: Boolean(parsed.launchAtLogin),
            debugMode: Boolean(parsed.debugMode),
            recordPayloadPreview:
              typeof parsed.recordPayloadPreview === "boolean"
                ? parsed.recordPayloadPreview
                : DEFAULT_USER_CONFIG.recordPayloadPreview,
            runtimeEnvironmentFields:
              normalizeRuntimeEnvironmentFields(parsed.runtimeEnvironmentFields) ??
              [...RUNTIME_ENVIRONMENT_FIELD_IDS],
            toolchainTools: normalizeToolchainTools(parsed.toolchainTools) ?? [],
            toolchainSuggestions: normalizeToolchainSuggestions(parsed.toolchainSuggestions),
            managementEnabled: parsed.managementEnabled === true,
            managementPort: clampInt(
              parsed.managementPort,
              DEFAULT_USER_CONFIG.managementPort,
              1024,
              65535
            ),
            locale: normalizeLocalePreference(parsed.locale),
          };
        }
      }
    } catch {
      // Corrupt config falls back to defaults and writes a fresh file.
    }
    const defaults = { ...DEFAULT_USER_CONFIG };
    this.saveRaw(defaults);
    return defaults;
  }

  private save(): void {
    this.saveRaw(this.config);
  }

  private saveRaw(cfg: UserConfig): void {
    writeFileAtomic(this.filePath, JSON.stringify(cfg, null, 2));
  }
}
