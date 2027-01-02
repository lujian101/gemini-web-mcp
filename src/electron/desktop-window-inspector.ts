import { BrowserWindow, screen } from "electron";
import type { DesktopWindowInspection, DesktopWindowInspector } from "../core/desktop-control.js";
import { classifyDesktopFocusSensitivity } from "../core/desktop-control-preset.js";
import { readWindowsForegroundWindow } from "./windows-foreground-window.js";

export function createDesktopWindowInspector(approvalPending: () => boolean): DesktopWindowInspector {
  const approvalState = (): DesktopWindowInspection => ({
    approvalVisible: approvalPending(), hubWindows: [], foreground: null,
  });
  const visibleHubWindows = () => BrowserWindow.getAllWindows()
    .filter(window => !window.isDestroyed() && window.isVisible() && !window.isMinimized())
    .map(window => screen.dipToScreenRect(window, window.getBounds()));

  return ({ stage, operation, tool, args }) => {
    const state = approvalState();
    if (state.approvalVisible || stage === "before_enqueue" || operation === "desktop_observe") return state;

    if (classifyDesktopFocusSensitivity(tool, args) !== "keyboard_mouse") {
      return { ...state, hubWindows: visibleHubWindows(), foreground: null, protectedTarget: false };
    }

    return readWindowsForegroundWindow().then(foreground => {
      const current = approvalState();
      if (current.approvalVisible) return current;
      if (!foreground) return null;
      return { ...current, hubWindows: visibleHubWindows(), foreground, protectedTarget: foreground.pid === process.pid };
    });
  };
}
