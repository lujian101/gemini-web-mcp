import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "../config.js";

export const MAIN_WINDOW_DEFAULT_WIDTH = 1280;
export const MAIN_WINDOW_DEFAULT_HEIGHT = 860;
export const MAIN_WINDOW_MIN_WIDTH = 520;
export const MAIN_WINDOW_MIN_HEIGHT = 540;
export const WINDOW_STATE_FILENAME = "window-state.json";

export interface WindowBoundsState {
  width: number;
  height: number;
  x?: number;
  y?: number;
  maximized?: boolean;
}

export interface DisplayWorkArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

const MIN_VISIBLE_WIDTH = 120;
const MIN_VISIBLE_HEIGHT = 80;

function toFiniteInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.round(value);
}

function clampDimension(value: number, min: number, max?: number): number {
  const safeMax = max !== undefined && Number.isFinite(max) && max > 0 ? Math.max(min, Math.round(max)) : undefined;
  const rounded = Math.round(value);
  if (safeMax !== undefined) {
    return Math.min(safeMax, Math.max(min, rounded));
  }
  return Math.max(min, rounded);
}

function findMatchingDisplay(
  x: number,
  y: number,
  width: number,
  height: number,
  displays: readonly DisplayWorkArea[]
): DisplayWorkArea | null {
  for (const d of displays) {
    const overlapX = Math.min(x + width, d.x + d.width) - Math.max(x, d.x);
    const overlapY = Math.min(y + height, d.y + d.height) - Math.max(y, d.y);
    const titlebarReachable = y >= d.y - 10 && y <= d.y + d.height - 40;
    if (overlapX >= MIN_VISIBLE_WIDTH && overlapY >= MIN_VISIBLE_HEIGHT && titlebarReachable) {
      return d;
    }
  }
  return null;
}

/**
 * Resolve persisted window bounds against active display work areas.
 * Ensures windows always respect min dimensions and never restore off-screen
 * after monitor layout changes.
 */
export function resolveWindowBounds(
  saved: Partial<WindowBoundsState> | null | undefined,
  displays: readonly DisplayWorkArea[]
): WindowBoundsState {
  const rawWidth = toFiniteInt(saved?.width) ?? MAIN_WINDOW_DEFAULT_WIDTH;
  const rawHeight = toFiniteInt(saved?.height) ?? MAIN_WINDOW_DEFAULT_HEIGHT;
  const rawX = toFiniteInt(saved?.x);
  const rawY = toFiniteInt(saved?.y);
  const maximized = saved?.maximized === true ? true : undefined;

  let width = Math.max(MAIN_WINDOW_MIN_WIDTH, rawWidth);
  let height = Math.max(MAIN_WINDOW_MIN_HEIGHT, rawHeight);

  if (displays.length === 0) {
    return {
      width,
      height,
      ...(rawX !== undefined && rawY !== undefined ? { x: rawX, y: rawY } : {}),
      ...(maximized ? { maximized: true } : {}),
    };
  }

  if (rawX !== undefined && rawY !== undefined) {
    const matched = findMatchingDisplay(rawX, rawY, width, height, displays);
    if (matched) {
      width = clampDimension(width, MAIN_WINDOW_MIN_WIDTH, matched.width);
      height = clampDimension(height, MAIN_WINDOW_MIN_HEIGHT, matched.height);
      return {
        width,
        height,
        x: rawX,
        y: rawY,
        ...(maximized ? { maximized: true } : {}),
      };
    }
  }

  const primary = displays[0]!;
  width = clampDimension(width, MAIN_WINDOW_MIN_WIDTH, primary.width);
  height = clampDimension(height, MAIN_WINDOW_MIN_HEIGHT, primary.height);
  return {
    width,
    height,
    ...(maximized ? { maximized: true } : {}),
  };
}

export function loadWindowState(stateDir: string): Partial<WindowBoundsState> | null {
  try {
    const filePath = path.join(stateDir, WINDOW_STATE_FILENAME);
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Partial<WindowBoundsState>;
  } catch {
    return null;
  }
}

export function saveWindowState(stateDir: string, state: WindowBoundsState): void {
  try {
    const filePath = path.join(stateDir, WINDOW_STATE_FILENAME);
    const payload: WindowBoundsState = {
      width: Math.max(MAIN_WINDOW_MIN_WIDTH, Math.round(state.width)),
      height: Math.max(MAIN_WINDOW_MIN_HEIGHT, Math.round(state.height)),
      ...(toFiniteInt(state.x) !== undefined ? { x: Math.round(state.x!) } : {}),
      ...(toFiniteInt(state.y) !== undefined ? { y: Math.round(state.y!) } : {}),
      ...(state.maximized ? { maximized: true } : {}),
    };
    writeFileAtomic(filePath, `${JSON.stringify(payload, null, 2)}\n`);
  } catch {
    // Window state persistence is best-effort and must never block shutdown.
  }
}
