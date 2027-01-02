import { describe, it, expect } from "vitest";
import {
  DesktopControlBlock,
  type DesktopWindowInspection,
} from "../src/core/desktop-control.js";
import { classifyDesktopFocusSensitivity } from "../src/core/desktop-control-preset.js";
import { guardDesktopWindow } from "../src/core/desktop-window-guard.js";

const baseInspection = (overrides: Partial<DesktopWindowInspection> = {}): DesktopWindowInspection => ({
  approvalVisible: false,
  hubWindows: [{ x: 2400, y: 100, width: 1200, height: 800 }],
  foreground: { processName: "notepad.exe", title: "无标题 - 记事本" },
  protectedTarget: false,
  ...overrides,
});

const geminiForeground = { processName: "chrome.exe", title: "Gemini - Google Chrome" };

function captureBlock(fn: () => void): DesktopControlBlock {
  try {
    fn();
  } catch (error) {
    if (error instanceof DesktopControlBlock) return error;
    throw error;
  }
  throw new Error("Expected DesktopControlBlock, but guard passed");
}

describe("桌面保护窗口门禁与焦点敏感度分类", () => {
  it("classifies tool focus sensitivity by real tool behavior and parameters", () => {
    expect(classifyDesktopFocusSensitivity("Notification", { title: "a" })).toBe("non_window");
    expect(classifyDesktopFocusSensitivity("clipboard", { mode: "set", text: "a" })).toBe("non_window");
    expect(classifyDesktopFocusSensitivity("App", {})).toBe("named_window");
    expect(classifyDesktopFocusSensitivity("App", { mode: "launch", name: "Notepad" })).toBe("named_window");
    expect(classifyDesktopFocusSensitivity("App", { mode: "switch", name: "Notepad" })).toBe("named_window");
    expect(classifyDesktopFocusSensitivity("App", { mode: "launch_executable", executable: "C:/Windows/notepad.exe" })).toBe("named_window");
    expect(classifyDesktopFocusSensitivity("App", { mode: "resize", name: "Notepad" })).toBe("named_window");
    expect(classifyDesktopFocusSensitivity("App", { mode: "resize" })).toBe("keyboard_mouse");
    expect(classifyDesktopFocusSensitivity("App", { mode: "resize", name: "  " })).toBe("keyboard_mouse");
    for (const tool of ["Click", "Type", "Scroll", "Move", "Shortcut", "MultiSelect", "MultiEdit", "UnknownFutureTool"]) {
      expect(classifyDesktopFocusSensitivity(tool, {})).toBe("keyboard_mouse");
    }
  });

  it("keeps approval-window freeze and observation exemption intact", () => {
    expect(captureBlock(() => guardDesktopWindow(
      baseInspection({ approvalVisible: true }), {}, false, "before_enqueue", "Notification"
    )).code).toBe("frozen");
    expect(captureBlock(() => guardDesktopWindow(
      baseInspection({ approvalVisible: true }), {}, true, "before_approval", "App"
    )).code).toBe("frozen");
    expect(() => guardDesktopWindow(
      baseInspection({ foreground: geminiForeground }), {}, false, "before_approval", "Snapshot"
    )).not.toThrow();
  });

  it("never blocks notifications or clipboard on Gemini foreground or text content", () => {
    const inspection = baseInspection({ foreground: geminiForeground });
    expect(() => guardDesktopWindow(
      inspection, { title: "Gemini", message: "任务完成", app_id: "App.UserModel" }, true, "before_approval", "Notification"
    )).not.toThrow();
    expect(() => guardDesktopWindow(
      inspection, { mode: "set", text: "Gemini Web MCP /oauth/authorize" }, true, "before_approval", "Clipboard"
    )).not.toThrow();
  });

  it("allows named App launch/switch to move focus away from Gemini, but blocks protected targets and hub coordinates", () => {
    const inspection = baseInspection({ foreground: geminiForeground });
    expect(() => guardDesktopWindow(
      inspection, { mode: "launch", name: "记事本" }, true, "before_approval", "App"
    )).not.toThrow();
    expect(() => guardDesktopWindow(
      inspection, { mode: "switch", name: "无标题 - 记事本" }, true, "before_forward", "App"
    )).not.toThrow();
    expect(() => guardDesktopWindow(
      inspection, { mode: "launch_executable", executable: "C:\\Windows\\System32\\notepad.exe" }, true, "before_approval", "App"
    )).not.toThrow();

    for (const args of [
      { mode: "launch", name: "Gemini" },
      { mode: "switch", name: "Gemini Web MCP 管理中枢" },
      { mode: "switch", name: "http://127.0.0.1:48800/oauth/authorize?client_id=x" },
      { mode: "launch_executable", executable: "C:\\Tools\\Gemini Web MCP.exe" },
    ]) {
      const block = captureBlock(() => guardDesktopWindow(inspection, args, true, "before_approval", "App"));
      expect(block.code).toBe("protected");
      expect(block.detail).toBe("argument_target");
    }

    const pointBlock = captureBlock(() => guardDesktopWindow(
      inspection, { mode: "launch", name: "记事本", window_loc: [2450, 150] }, true, "before_approval", "App"
    ));
    expect(pointBlock).toMatchObject({ code: "protected", detail: "argument_point" });
  });

  it("keeps strict foreground protection on keyboard/mouse injection and unnamed window resize", () => {
    const gemini = baseInspection({ foreground: geminiForeground });
    for (const [tool, args] of [
      ["Click", { loc: [10, 20] }],
      ["Type", { text: "hello", loc: [10, 20] }],
      ["Shortcut", { shortcut: "ctrl+a" }],
      ["App", { mode: "resize" }],
    ] as const) {
      const block = captureBlock(() => guardDesktopWindow(gemini, args, true, "before_approval", tool));
      expect(block).toMatchObject({ code: "protected", detail: "foreground_gemini", guardStage: "before_approval" });
    }

    expect(captureBlock(() => guardDesktopWindow(
      baseInspection({ foreground: { processName: "Gemini Web MCP.exe", title: "Settings" } }), {}, true, "before_forward", "Click"
    )).detail).toBe("foreground_hub");

    expect(captureBlock(() => guardDesktopWindow(
      baseInspection({ protectedTarget: true }), {}, true, "before_approval", "Click"
    )).detail).toBe("protected_target");

    expect(captureBlock(() => guardDesktopWindow(
      baseInspection({ foreground: null }), {}, true, "before_approval", "Click"
    )).code).toBe("unavailable");

    expect(captureBlock(() => guardDesktopWindow(
      baseInspection({ hubWindows: [{ x: Number.NaN, y: 0, width: 10, height: 10 }] }), {}, true, "before_approval", "App"
    )).code).toBe("unavailable");
  });
});
