import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  allocateServerId,
  connectionSignature,
  extractMcpImportMap,
  formatStandardMcpServersJson,
  getScopeGroupKey,
  isSensitiveBridgeKey,
  MASKED_SECRET_VALUE,
  normalizeMcpBridgeScope,
  normalizeMcpBridgeServerConfig,
  resolveEffectiveBridgeCwd,
  type McpBridgeManager,
  type McpBridgeScope,
  type McpBridgeServerConfig,
} from "./mcp-bridge.js";

export type BridgePlanRequest = {
  source: "scan" | "paste";
  text?: string;
  scanRoot?: string;
  scope: McpBridgeScope;
  edits?: Record<string, { name?: string; secrets?: Record<string, string>; json?: string }>;
  commit?: string[];
};

export type BridgePlanRow = {
  key: string;
  name: string;
  source: string;
  status: "ready" | "duplicate" | "conflict" | "missing" | "invalid" | "imported" | "failed";
  detail: string;
  connection: string;
  existing?: string;
  fields?: string[];
  preview?: string;
};

export type BridgePlanResponse = { ok: boolean; error?: string; rows?: BridgePlanRow[] };

type Edit = NonNullable<BridgePlanRequest["edits"]>[string];
type RawRow = {
  key: string;
  name: string;
  source: string;
  value: unknown;
  fingerprint: string;
  unreadable?: boolean;
};

const MAX_SOURCE_BYTES = 8 * 1024 * 1024;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const own = (object: object, key: string) => Object.prototype.hasOwnProperty.call(object, key);

function readSource(filePath: string): string {
  // Only fixed discovery targets reach this function. Reject redirected files and
  // folders, devices and oversized files before parsing.
  const realPath = fs.realpathSync(filePath);
  const compare = (value: string) => (process.platform === "win32" ? value.toLowerCase() : value);
  if (compare(realPath) !== compare(path.resolve(filePath))) throw new Error("redirected source");
  const before = fs.lstatSync(realPath);
  if (!before.isFile() || before.size > MAX_SOURCE_BYTES) throw new Error("invalid source");
  const fd = fs.openSync(realPath, "r");
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_SOURCE_BYTES || stat.dev !== before.dev || stat.ino !== before.ino)
      throw new Error("invalid source");
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) break;
      offset += count;
    }
    const after = fs.fstatSync(fd);
    const current = fs.lstatSync(realPath);
    if (
      offset !== stat.size ||
      stat.mtimeMs !== after.mtimeMs ||
      stat.size !== after.size ||
      !current.isFile() ||
      current.dev !== stat.dev ||
      current.ino !== stat.ino ||
      current.mtimeMs !== after.mtimeMs ||
      current.size !== after.size ||
      compare(fs.realpathSync(filePath)) !== compare(realPath)
    ) {
      throw new Error("changed source");
    }
    return bytes.subarray(0, offset).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function readRows(manager: McpBridgeManager, request: BridgePlanRequest): RawRow[] {
  const rows: RawRow[] = [];
  function append(
    text: string,
    source: string,
    identity: string,
    options?: {
      format: "json" | "toml";
      scope: McpBridgeScope;
    },
  ) {
    const fingerprint = hash(text);
    try {
      const { map, sourceHint } = extractMcpImportMap(text, {
        format: options?.format,
        allowFlatRoot: !options,
      });
      for (const [name, value] of Object.entries(map)) {
        rows.push({
          key: hash(JSON.stringify([identity, name])),
          name,
          source: options
            ? options.scope.kind === "project"
              ? `${source} · 项目`
              : source
            : (sourceHint ?? source),
          value,
          fingerprint,
        });
      }
    } catch {
      rows.push({
        key: hash(JSON.stringify([identity, null])),
        name: "配置文件",
        source,
        value: null,
        fingerprint,
        unreadable: true,
      });
    }
  }
  if (request.source === "paste") {
    append(request.text ?? "", "粘贴配置", "paste");
  } else {
    for (const target of manager.getImportDiscoveryTargets(request.scanRoot)) {
      const identity = process.platform === "win32" ? target.filePath.toLowerCase() : target.filePath;
      try {
        append(readSource(target.filePath), target.source, identity, {
          format: target.format,
          scope: target.scope,
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        rows.push({
          key: hash(JSON.stringify([identity, null])),
          name: "配置文件",
          source: target.source,
          value: null,
          fingerprint: "",
          unreadable: true,
        });
      }
    }
  }
  return rows;
}

function missingValue(value: unknown, allowEmpty = false): boolean {
  if (typeof value !== "string") return value == null;
  const trimmed = value.trim().replace(/^Bearer(?:\s+|$)/i, "");
  return (
    (!trimmed && !allowEmpty) ||
    trimmed === MASKED_SECRET_VALUE ||
    /\$\{[^}]+\}|\{\{[^}]+\}\}|\{env:[^}]+\}|^\$[A-Za-z_][\w]*$|^%[^%]+%$|^<[^>]+>$|^\*{3,}$|^(?:YOUR[_ -].+|REPLACE[_ -].+|CHANGE[_ -]?ME|TODO)$/i.test(
      trimmed,
    )
  );
}

function checkedRecord(value: unknown): Record<string, unknown> {
  if (value === undefined) return Object.create(null);
  if (!record(value)) throw new Error("invalid record");
  const result: Record<string, unknown> = Object.create(null);
  for (const [key, entry] of Object.entries(value)) {
    if (
      !key ||
      key === "__proto__" ||
      /[\r\n\0]/.test(key) ||
      (!["string", "number", "boolean"].includes(typeof entry) && entry !== null)
    )
      throw new Error("invalid field");
    result[key] = entry;
  }
  return result;
}

function candidate(
  raw: RawRow,
  edit: Edit | undefined,
  scope: McpBridgeScope,
): {
  config: McpBridgeServerConfig;
  missing: string[];
} {
  const value = edit?.json === undefined ? raw.value : JSON.parse(edit.json);
  if (!record(value)) throw new Error("invalid entry");
  const input = { ...value };
  const name = edit?.name ?? (typeof input.name === "string" ? input.name : raw.name);
  if (!name.trim() || name.length > 120 || /[\r\n\0]/.test(name)) throw new Error("invalid name");
  const env = checkedRecord(input.env ?? input.environment);
  const headers = checkedRecord(input.headers ?? input.http_headers);
  const required = new Set<string>();
  const bearerReference = own(input, "bearer_token_env_var");
  if (bearerReference) {
    if (typeof input.bearer_token_env_var !== "string" || !input.bearer_token_env_var.trim())
      throw new Error("invalid bearer reference");
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === "authorization") delete headers[key];
    }
    headers.Authorization = "";
    required.add("headers.Authorization");
  }
  if (own(input, "env_http_headers")) {
    const references = checkedRecord(input.env_http_headers);
    for (const [key, reference] of Object.entries(references)) {
      if (typeof reference !== "string" || !reference.trim()) throw new Error("invalid header reference");
      if (bearerReference && key.toLowerCase() === "authorization")
        throw new Error("ambiguous authorization reference");
      for (const existingKey of Object.keys(headers)) {
        if (existingKey.toLowerCase() === key.toLowerCase()) delete headers[existingKey];
      }
      headers[key] = "";
      required.add(`headers.${key}`);
    }
  }
  if (own(input, "env_vars")) {
    if (
      !Array.isArray(input.env_vars) ||
      input.env_vars.some((key) => typeof key !== "string" || !key.trim())
    )
      throw new Error("invalid env reference");
    for (const key of input.env_vars as string[]) {
      if (key === "__proto__" || /[\r\n\0]/.test(key)) throw new Error("invalid env reference");
      if (!own(env, key)) env[key] = "";
      required.add(`env.${key}`);
    }
  }
  const headerNames = Object.keys(headers).map((key) => key.toLowerCase());
  if (
    new Set(headerNames).size !== headerNames.length ||
    Object.keys(headers).some((key) => !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key))
  )
    throw new Error("invalid or duplicate header");
  const missing: string[] = [];
  const protectedFields: string[] = [];
  for (const [prefix, fields] of [
    ["env", env],
    ["headers", headers],
  ] as const) {
    for (const [key, original] of Object.entries(fields)) {
      if (typeof original === "string" && (prefix === "headers" ? /[\r\n\0]/ : /\0/).test(original))
        throw new Error("invalid field value");
      const field = `${prefix}.${key}`;
      const allowEmpty = !required.has(field) && !isSensitiveBridgeKey(key);
      if (!missingValue(original, allowEmpty)) continue;
      const replacement = edit?.secrets && own(edit.secrets, field) ? edit.secrets[field] : undefined;
      if (typeof replacement !== "string" || missingValue(replacement) || /[\r\n\0]/.test(replacement)) {
        missing.push(field);
      } else {
        protectedFields.push(field);
        fields[key] =
          bearerReference && field === "headers.Authorization" && !/^Bearer\s+/i.test(replacement)
            ? `Bearer ${replacement}`
            : replacement;
      }
    }
  }
  const transport = input.transport ?? input.type;
  if (
    transport !== undefined &&
    (typeof transport !== "string" ||
      !["stdio", "local", "sse", "remote", "http", "streamable-http", "streamablehttp"].includes(
        transport.trim().toLowerCase(),
      ))
  )
    throw new Error("invalid transport");
  for (const field of ["command", "args"] as const) {
    const item = input[field];
    if (
      item !== undefined &&
      !(field === "command" && typeof item === "string") &&
      !(Array.isArray(item) && item.every((part) => typeof part === "string"))
    )
      throw new Error("invalid arguments");
  }
  if (input.cwd !== undefined && typeof input.cwd !== "string") throw new Error("invalid cwd");
  if (input.url !== undefined && typeof input.url !== "string") throw new Error("invalid url");
  const config = normalizeMcpBridgeServerConfig(
    {
      ...input,
      name,
      env,
      headers,
      scope,
      source: raw.source,
      protectedFields,
      // Omitted cwd follows the destination project, never a different source project.
      cwd: input.cwd,
      // Imports never grant automatic access or publish tools before activation.
      enabled: false,
      exposeFlat: false,
      approvalPolicy: "ask",
      readOnlyTools: [],
      createdAt: undefined,
      updatedAt: undefined,
    },
    { id: name, forceDisabled: true },
  );
  if (
    (config.transport === "stdio" && Object.keys(headers).length) ||
    (config.transport !== "stdio" && Object.keys(env).length)
  )
    throw new Error("incompatible fields");
  if (
    config.transport === "stdio" &&
    [config.command, ...(config.args ?? []), config.cwd].some(
      (part) => part !== undefined && /\$\{[^}]+\}|\{\{[^}]+\}\}|\{env:[^}]+\}|\0/.test(part),
    )
  )
    throw new Error("unresolved command");
  if (config.url && /\$\{|\{\{|%7B/i.test(config.url)) throw new Error("unresolved url");
  return { config, missing };
}

function connectionLabel(config: McpBridgeServerConfig): string {
  // Arguments, URL paths/query/userinfo, headers and environment values can all
  // contain credentials. Only expose the transport and a limited endpoint label.
  if (config.transport === "stdio") {
    const program = path.basename(config.command ?? "");
    const label = /^[\w.-]{1,48}$/.test(program) ? program : "本地命令";
    const cwd = config.cwd
      ? "指定工作目录"
      : config.scope?.kind === "project"
        ? "目标项目根目录"
        : "默认工作目录";
    return `${label} · ${config.args?.length ?? 0} 个参数 · ${cwd}`;
  }
  return `${config.transport} · ${new URL(config.url!).origin}`;
}

function classify(
  config: McpBridgeServerConfig,
  existing: McpBridgeServerConfig[],
): {
  status: "duplicate" | "conflict" | "ready";
  detail: string;
  existing?: string;
} {
  const sameScope = existing.filter(
    (item) => getScopeGroupKey(item.scope) === getScopeGroupKey(config.scope),
  );
  const duplicate = sameScope.find((item) => connectionSignature(item) === connectionSignature(config));
  if (duplicate)
    return {
      status: "duplicate",
      detail: "相同连接将自动跳过",
      existing: `${duplicate.name} · ${connectionLabel(duplicate)}`,
    };
  const conflict = sameScope.find(
    (item) => item.name.trim().toLowerCase() === config.name.trim().toLowerCase(),
  );
  if (conflict) {
    const changes = [
      conflict.transport !== config.transport && "连接方式",
      conflict.command !== config.command && "启动命令",
      JSON.stringify(conflict.args) !== JSON.stringify(config.args) && "启动参数",
      resolveEffectiveBridgeCwd(conflict) !== resolveEffectiveBridgeCwd(config) && "工作目录",
      conflict.url !== config.url && "服务地址",
      JSON.stringify(conflict.env) !== JSON.stringify(config.env) && "环境变量",
      JSON.stringify(conflict.headers) !== JSON.stringify(config.headers) && "请求头",
    ].filter(Boolean);
    return {
      status: "conflict",
      detail: `同名服务的${changes.join("、") || "配置"}不同，改名可保留两份`,
      existing: `${conflict.name} · ${connectionLabel(conflict)}`,
    };
  }
  return { status: "ready", detail: "可以导入" };
}

type Preview = { context: string; fingerprints: Map<string, string> };
function reviewedFingerprint(raw: RawRow, edit?: Edit): string {
  return hash(JSON.stringify([raw.fingerprint, edit?.name, edit?.json, edit?.secrets]));
}

function previewContext(request: BridgePlanRequest): string {
  return JSON.stringify([
    request.source,
    getScopeGroupKey(request.scope),
    request.scanRoot ? getScopeGroupKey({ kind: "project", root: request.scanRoot }) : "",
  ]);
}

// Called only by the main process. Never send the returned string over IPC.
export function exportReviewedScan(
  manager: McpBridgeManager,
  request: BridgePlanRequest,
  key: string,
): string {
  const previous = previews.get(manager);
  if (
    request.source !== "scan" ||
    request.commit ||
    !previous ||
    previous.context !== previewContext(request)
  ) {
    throw new Error("需要重新扫描");
  }
  const raw = readRows(manager, request).find((item) => item.key === key);
  const edit = request.edits?.[key];
  if (!raw || previous.fingerprints.get(key) !== reviewedFingerprint(raw, edit))
    throw new Error("配置已变化");
  const { config, missing } = candidate(raw, edit, request.scope);
  if (missing.length || manager.isImportSelf(config)) throw new Error("配置不可用");
  return formatStandardMcpServersJson(config, { masked: false });
}

function maskedPreview(config: McpBridgeServerConfig): string {
  const hide = (fields?: Record<string, string>) =>
    fields && Object.fromEntries(Object.keys(fields).map((key) => [key, MASKED_SECRET_VALUE]));
  return formatStandardMcpServersJson(
    {
      ...config,
      command: config.command && (/^[\w.-]+$/.test(config.command) ? config.command : MASKED_SECRET_VALUE),
      args: config.args?.map(() => MASKED_SECRET_VALUE),
      url: config.url && new URL(config.url).origin + "/…",
      env: hide(config.env),
      headers: hide(config.headers),
    },
    { masked: true },
  );
}
const previews = new WeakMap<McpBridgeManager, Preview>();

/** Plan and commit synchronously, so storage and duplicate checks cannot interleave. */
export function planBridgeImport(
  manager: McpBridgeManager,
  request: BridgePlanRequest,
  projectRoots: readonly string[],
): BridgePlanResponse {
  if (
    !record(request) ||
    !["scan", "paste"].includes(request.source) ||
    (request.text !== undefined && typeof request.text !== "string") ||
    (request.scanRoot !== undefined && typeof request.scanRoot !== "string") ||
    (request.edits !== undefined && !record(request.edits)) ||
    (request.commit !== undefined &&
      (!Array.isArray(request.commit) || request.commit.some((key) => typeof key !== "string")))
  )
    return { ok: false, error: "导入请求无效" };
  const scope = normalizeMcpBridgeScope(request.scope);
  const registered = (root: string) =>
    projectRoots.some(
      (item) =>
        getScopeGroupKey({ kind: "project", root: item }) === getScopeGroupKey({ kind: "project", root }),
    );
  if (!scope || (scope.kind === "project" && !registered(scope.root)))
    return { ok: false, error: "目标项目未登记" };
  if (request.source === "scan" && request.scanRoot && !registered(request.scanRoot))
    return { ok: false, error: "扫描项目未登记" };
  if (request.text && Buffer.byteLength(request.text) > MAX_SOURCE_BYTES)
    return { ok: false, error: "导入内容过大" };

  const context = previewContext(request);
  const rawRows = readRows(manager, request);
  const selected = new Set(request.commit ?? []);
  const previous = previews.get(manager);
  const committing = request.commit !== undefined;
  const existing = manager.listConfigs();
  const pending: McpBridgeServerConfig[] = [];
  const unselected = new Map<BridgePlanRow, McpBridgeServerConfig>();
  const rows: BridgePlanRow[] = [];
  const fingerprints = new Map<string, string>();
  for (const raw of rawRows) {
    const edit = request.edits && own(request.edits, raw.key) ? request.edits[raw.key] : undefined;
    // Bind the preview to the exact reviewed replacement, including secrets.
    const fingerprint = reviewedFingerprint(raw, edit);
    fingerprints.set(raw.key, fingerprint);
    const row: BridgePlanRow = {
      key: raw.key,
      name: raw.name,
      source: raw.source,
      status: "invalid",
      detail: "连接配置无效，请修复配置对象",
      connection: "",
    };
    rows.push(row);
    if (
      committing &&
      selected.has(raw.key) &&
      (previous?.context !== context || previous.fingerprints.get(raw.key) !== fingerprint)
    ) {
      row.status = "failed";
      row.detail = "来源配置已变化或未经预览，请重新预览后提交";
      continue;
    }
    try {
      if (
        edit !== undefined &&
        (!record(edit) ||
          (edit.name !== undefined && typeof edit.name !== "string") ||
          (edit.json !== undefined &&
            (typeof edit.json !== "string" || Buffer.byteLength(edit.json) > MAX_SOURCE_BYTES)) ||
          (edit.secrets !== undefined && !record(edit.secrets)))
      )
        throw new Error("invalid edit");
      if (edit?.json === undefined) {
        if (raw.unreadable) {
          row.detail =
            request.source === "paste"
              ? "无法解析配置，请返回检查引号、逗号和括号"
              : "来源文件无法读取或解析，请检查后重新扫描";
          continue;
        }
        if (record(raw.value) && (raw.value.disabled === true || raw.value.enabled === false)) {
          row.detail = "来源已停用，此项默认跳过";
          continue;
        }
      }
      const { config, missing } = candidate(raw, edit, scope);
      row.name = config.name;
      row.connection = connectionLabel(config);
      row.preview = maskedPreview(config);
      if (manager.isImportSelf(config)) {
        row.detail = "禁止导入指向本机自身的桥接服务";
        continue;
      }
      if (missing.length) {
        row.status = "missing";
        row.detail = "请补填连接所需的值";
        row.fields = missing;
        continue;
      }
      if (committing && !selected.has(raw.key)) unselected.set(row, config);
      Object.assign(row, classify(config, [...existing, ...pending]));
      if (row.status !== "ready") continue;
      if (!committing || !selected.has(raw.key)) {
        if (!committing) pending.push(config);
        continue;
      }
      const id = allocateServerId(config.id, new Set(existing.map((item) => item.id)));
      try {
        manager.addServer({ ...config, id });
      } catch {
        // A listener can throw after the durable write. The published record
        // remains the authoritative indication of successful persistence.
      }
      const saved = manager.getServerConfig(id);
      if (saved) {
        existing.push(saved);
        row.status = "imported";
        row.detail = "已保存，等待手动启用";
      } else {
        row.status = "failed";
        row.detail = "保存失败，请重试";
      }
    } catch {
      // Do not return parser errors containing arbitrary configuration content.
      row.status = "invalid";
    }
  }
  if (committing) {
    for (const [row, config] of unselected) {
      delete row.existing;
      Object.assign(row, classify(config, [...existing, ...pending]));
      if (row.status === "ready") pending.push(config);
    }
  }
  for (const key of selected) {
    if (!rawRows.some((raw) => raw.key === key))
      rows.push({
        key,
        name: "来源条目",
        source: "导入配置",
        status: "failed",
        detail: "来源条目已不存在，请重新预览",
        connection: "",
      });
  }
  if (!committing) previews.set(manager, { context, fingerprints });
  return { ok: true, rows };
}
