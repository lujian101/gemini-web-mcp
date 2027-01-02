import {
  DesktopControlBlock,
  type DesktopGuardStage,
  type DesktopWindowInspection,
} from "./desktop-control.js";
import { classifyDesktopFocusSensitivity } from "./desktop-control-preset.js";

type WindowRect = DesktopWindowInspection["hubWindows"][number];
const hubName = /\bgemini[\s_-]+web[\s_-]+mcp\b/i;
const geminiTitle = /(?:^gemini(?:$|\s*[-–—|:]|\s+(?:web|google|ai|chat))|\bgoogle gemini\b|\bgemini (?:对话|聊天|应用)\b|与\s*gemini\s*(?:对话|聊天))/i;
const targetField = /^(?:(?:target|window|app)(?:_?(?:name|title|url|process))?|process(?:_?name)?|name|title|url|executable)$/i;

function protectedLabel(value: string): boolean {
  const label = value.trim();
  if (hubName.test(label) || geminiTitle.test(label.replace(/\s+[-–—|]\s+(?:Google Chrome|Microsoft Edge|Mozilla Firefox|Brave|Opera|Vivaldi).*$/i, ""))) {
    return true;
  }
  if (/^\/oauth\/authorize(?:[/?#]|$)/i.test(label)) return true;
  try {
    const url = new URL(label);
    return url.hostname === "gemini.google.com" ||
      (/^https?:$/.test(url.protocol) && /^\/oauth\/authorize\/?$/i.test(url.pathname));
  } catch {
    return false;
  }
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function contains(rectangles: readonly WindowRect[], x: unknown, y: unknown): boolean {
  return finite(x) && finite(y) && rectangles.some(rect =>
    x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height);
}

function protectedArguments(
  args: Readonly<Record<string, unknown>>,
  rectangles: readonly WindowRect[],
  includeTextTargets = true
): "target" | "point" | null {
  let textTargetHit = false;
  const stack: { value: unknown; target?: boolean }[] = [{ value: args }];
  while (stack.length) {
    const { value, target } = stack.pop()!;
    if (includeTextTargets && !textTargetHit && typeof value === "string" && target && protectedLabel(value)) {
      textTargetHit = true;
    }
    if (Array.isArray(value)) {
      if (value.length === 2 && contains(rectangles, value[0], value[1])) return "point";
      for (const item of value) stack.push({ value: item, target });
    } else if (value && typeof value === "object") {
      const fields = value as Record<string, unknown>;
      if (contains(rectangles, fields.x, fields.y)) return "point";
      for (const [key, item] of Object.entries(fields)) stack.push({ value: item, target: targetField.test(key) });
    }
  }
  return textTargetHit ? "target" : null;
}

function validHubWindows(hubWindows: DesktopWindowInspection["hubWindows"]): boolean {
  return Array.isArray(hubWindows) && hubWindows.every(rect =>
    rect && finite(rect.x) && finite(rect.y) && finite(rect.width) && rect.width > 0 &&
    finite(rect.height) && rect.height > 0);
}

export function guardDesktopWindow(
  inspection: DesktopWindowInspection,
  args: Readonly<Record<string, unknown>>,
  active: boolean,
  stage: DesktopGuardStage,
  tool = "",
): void {
  if (inspection.approvalVisible) throw new DesktopControlBlock("frozen", stage);
  if (inspection.protectedTarget) throw new DesktopControlBlock("protected", stage, "protected_target");
  if (!active) return;

  const sensitivity = classifyDesktopFocusSensitivity(tool, args);
  // Toast notifications and clipboard buffers never touch window focus or mouse/keyboard input.
  if (sensitivity === "non_window") return;

  const { foreground, hubWindows } = inspection;
  if (!validHubWindows(hubWindows)) throw new DesktopControlBlock("unavailable", stage);
  const argHit = protectedArguments(args, hubWindows);
  if (argHit) throw new DesktopControlBlock("protected", stage, argHit === "point" ? "argument_point" : "argument_target");

  // App launch/switch/named-resize only acts on the explicitly named target (already checked above),
  // so it may run even while Gemini is foreground to move focus onto the target application.
  if (sensitivity === "named_window") return;

  if (!foreground || typeof foreground.processName !== "string" || !foreground.processName.trim() ||
      typeof foreground.title !== "string") {
    throw new DesktopControlBlock("unavailable", stage);
  }
  if (hubName.test(foreground.processName) || hubName.test(foreground.title)) {
    throw new DesktopControlBlock("protected", stage, "foreground_hub");
  }
  if (protectedLabel(foreground.title)) {
    throw new DesktopControlBlock("protected", stage, "foreground_gemini");
  }
}
