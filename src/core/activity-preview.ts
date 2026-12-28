import { maskSensitiveArguments } from "./mcp-bridge.js";

export const ACTIVITY_RESPONSE_PREVIEW_CHARS = 4096;
const AUDIT_CREDENTIAL_KEY_PATTERN = /^(projectContext|project_context|pairingId|pairingCode|adminToken)$/i;
const AUDIT_JSON_CREDENTIAL_PATTERN =
  /("(?:projectContext|project_context|pairingId|pairingCode|adminToken)"\s*:\s*")[^"]*(")/gi;

export interface ToolResultLike {
  content?: Array<{ type: string; text?: string; mimeType?: string }>;
  structuredContent?: unknown;
  isError?: boolean;
}

export interface ActivityResultSummary {
  responsePreview: string;
  responseChars: number;
  responseTruncated: boolean;
  metrics: Record<string, string | number>;
}

const METRIC_NUMBER_KEYS = [
  "exitCode",
  "totalLines",
  "startLine",
  "endLine",
  "count",
  "addedLines",
  "removedLines",
  "durationMs",
  "sizeBytes",
] as const;

/**
 * Replace inline base64 / data-URL payloads with a compact placeholder so a single
 * screenshot or binary attachment cannot fill the entire 4 KB audit preview.
 */
export function collapseInlineBinaryData(text: string): string {
  return text
    .replace(/data:([a-zA-Z0-9/+.-]+);base64,[A-Za-z0-9+/=_-]{256,}/g, (_match, mime: string) => {
      return `[内联数据已省略 (${mime})]`;
    })
    .replace(/"([A-Za-z0-9+/]{1024,}={0,2})"/g, (match, payload: string) => {
      // Avoid collapsing plain repeated words or minified text: require base64-like mixed classes.
      const looksLikeBase64 = /[A-Z]/.test(payload) && /[a-z]/.test(payload) && /[0-9]/.test(payload);
      return looksLikeBase64 ? `"[长编码字符串已省略，共 ${payload.length} 字符]"` : match;
    });
}

function extractMetrics(parsed: Record<string, unknown>, isError: boolean): Record<string, string | number> {
  const metrics: Record<string, string | number> = {};
  if (typeof parsed.status === "string" && parsed.status.trim()) {
    metrics.status = parsed.status.slice(0, 40);
  }
  for (const key of METRIC_NUMBER_KEYS) {
    const value = parsed[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      metrics[key] = value;
    }
  }
  if (Array.isArray(parsed.matches)) {
    metrics.matches = parsed.matches.length;
  }
  if (Array.isArray(parsed.files)) {
    metrics.files = parsed.files.length;
  }
  if (Array.isArray(parsed.entries)) {
    metrics.entries = parsed.entries.length;
  }
  if ((isError || parsed.status === "error" || parsed.status === "denied" || parsed.status === "blocked") && typeof parsed.reason === "string") {
    metrics.reason = parsed.reason.slice(0, 200);
  }
  return metrics;
}

function extractRawText(result: ToolResultLike): string {
  if (Array.isArray(result.content) && result.content.length > 0) {
    return result.content
      .map((item) => {
        if (item.type === "text" && typeof item.text === "string") return item.text;
        if (item.type === "image") return `[图片返回内容${item.mimeType ? ` (${item.mimeType})` : ""}]`;
        if (item.type === "audio") return `[音频返回内容${item.mimeType ? ` (${item.mimeType})` : ""}]`;
        try {
          return JSON.stringify(item);
        } catch {
          return `[${item.type} 内容]`;
        }
      })
      .join("\n");
  }
  if (result.structuredContent !== undefined) {
    try {
      return JSON.stringify(result.structuredContent, null, 2);
    } catch {
      return String(result.structuredContent);
    }
  }
  return "";
}

/**
 * Project-context tokens and pairing credentials are bearer secrets; they must never
 * be persisted into activity-log.json via tool arguments or load_project_context output.
 */
export function redactActivityCredentials(text: string): string {
  return text.replace(AUDIT_JSON_CREDENTIAL_PATTERN, "$1••••••••$2");
}

function maskAuditArguments(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => maskAuditArguments(item));
  if (!value || typeof value !== "object") return value;
  const masked = maskSensitiveArguments(value) as Record<string, unknown>;
  for (const [key, entry] of Object.entries(masked)) {
    masked[key] = AUDIT_CREDENTIAL_KEY_PATTERN.test(key) ? "••••••••" : maskAuditArguments(entry);
  }
  return masked;
}

/**
 * Build a bounded, human-readable preview plus structured key metrics from any
 * MCP tool result (built-in JSON text or bridged content / structuredContent).
 */
export function summarizeToolResult(
  result: ToolResultLike,
  maxChars = ACTIVITY_RESPONSE_PREVIEW_CHARS
): ActivityResultSummary {
  const isError = result.isError === true;
  const rawText = redactActivityCredentials(extractRawText(result));
  if (!rawText) {
    return {
      responsePreview: "（无返回内容）",
      responseChars: 0,
      responseTruncated: false,
      metrics: isError ? { isError: 1 } : {},
    };
  }

  const metrics: Record<string, string | number> = {};
  try {
    const parsed: unknown = JSON.parse(rawText);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      Object.assign(metrics, extractMetrics(parsed as Record<string, unknown>, isError));
    }
  } catch {
    // Plain-text output (e.g. bridged shell or web tools) has no JSON metrics.
  }
  if (isError) metrics.isError = 1;

  const collapsed = collapseInlineBinaryData(rawText);
  const responseChars = rawText.length;
  const responseTruncated = collapsed.length > maxChars;
  const responsePreview = responseTruncated
    ? `${collapsed.slice(0, maxChars)}\n…（已截断，原文共 ${responseChars} 字符）`
    : collapsed;

  return { responsePreview, responseChars, responseTruncated, metrics };
}

/**
 * Mask secrets in tool arguments for audit storage; never throws on circular input.
 */
export function buildActivityArgsPreview(args: Record<string, unknown> | undefined): string {
  if (!args || Object.keys(args).length === 0) return "{}";
  try {
    return JSON.stringify(maskAuditArguments(args), null, 2).slice(0, ACTIVITY_RESPONSE_PREVIEW_CHARS);
  } catch {
    return "{}";
  }
}
