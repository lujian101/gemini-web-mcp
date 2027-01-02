export interface DesktopControlConfig {
  defaultMinutes: number;
}

export const DESKTOP_CONTROL_PRESET = {
  name: "Windows-MCP",
  command: "uvx",
  args: ["windows-mcp", "serve"],
  defaultMinutes: 10,
  disabledTools: ["PowerShell", "FileSystem", "Registry", "Process"],
  observationTools: ["Snapshot", "Screenshot", "DisplayInventory", "Wait", "WaitFor", "Scrape"],
} as const;

export function classifyDesktopControlTool(name: string, disabledTools: readonly string[]) {
  if (disabledTools.some(tool => tool.toLowerCase() === name.toLowerCase())) return "disabled";
  if (DESKTOP_CONTROL_PRESET.observationTools.some(tool => tool === name)) return "observation";
  return "control";
}

/**
 * How a desktop control tool interacts with the foreground window:
 * - "keyboard_mouse": injects clicks/keys/wheel into coordinates or the focused window (or an unknown tool, kept strict);
 * - "named_window": targets an explicitly named application/window (e.g. App launch/switch); can move focus AWAY from Gemini;
 * - "non_window": touches only clipboard buffers or system toasts, never window focus or keyboard/mouse input.
 */
export type DesktopFocusSensitivity = "keyboard_mouse" | "named_window" | "non_window";

export function classifyDesktopFocusSensitivity(
  tool: string,
  args: Readonly<Record<string, unknown>>
): DesktopFocusSensitivity {
  const name = tool.trim().toLowerCase();
  if (name === "notification" || name === "clipboard") return "non_window";
  if (name === "app") {
    const mode = typeof args.mode === "string" ? args.mode : "launch";
    const hasTargetName = typeof args.name === "string" && args.name.trim().length > 0;
    if (mode === "resize") return hasTargetName ? "named_window" : "keyboard_mouse";
    return "named_window";
  }
  return "keyboard_mouse";
}
