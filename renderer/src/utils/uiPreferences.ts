import type { AppTabId } from "../views/GuideView";

export const UI_PREFS_STORAGE_KEY = "gemini-web-mcp:ui-prefs:v1";

export type PersistedSkillFilter =
  | "all"
  | "focused"
  | "global"
  | "enabled"
  | "model-invocable"
  | "manual-only";

export type UiDensityLevel = 0 | 1 | 2;

export interface UiPreferences {
  sidebarCollapsed: boolean;
  lastTab: AppTabId | null;
  density: UiDensityLevel;
  skillsFilter: PersistedSkillFilter;
}

export const DEFAULT_UI_PREFERENCES: UiPreferences = {
  sidebarCollapsed: false,
  lastTab: null,
  density: 1,
  skillsFilter: "all",
};

const VALID_TABS = new Set<AppTabId>([
  "dashboard",
  "activity",
  "guide",
  "projects",
  "prompts",
  "context-preview",
  "skills",
  "mcp-bridge",
  "authorization",
  "security",
]);

const VALID_SKILL_FILTERS = new Set<PersistedSkillFilter>([
  "all",
  "focused",
  "global",
  "enabled",
  "model-invocable",
  "manual-only",
]);

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStorage(): StorageLike | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

function sanitizePreferences(raw: unknown): UiPreferences {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_UI_PREFERENCES };
  }
  const obj = raw as Record<string, unknown>;
  const sidebarCollapsed =
    typeof obj.sidebarCollapsed === "boolean"
      ? obj.sidebarCollapsed
      : DEFAULT_UI_PREFERENCES.sidebarCollapsed;
  const lastTab =
    typeof obj.lastTab === "string" && VALID_TABS.has(obj.lastTab as AppTabId)
      ? (obj.lastTab as AppTabId)
      : DEFAULT_UI_PREFERENCES.lastTab;
  const density: UiDensityLevel =
    obj.density === 0 || obj.density === 1 || obj.density === 2
      ? obj.density
      : DEFAULT_UI_PREFERENCES.density;
  const skillsFilter: PersistedSkillFilter =
    typeof obj.skillsFilter === "string" &&
    VALID_SKILL_FILTERS.has(obj.skillsFilter as PersistedSkillFilter)
      ? (obj.skillsFilter as PersistedSkillFilter)
      : DEFAULT_UI_PREFERENCES.skillsFilter;

  return { sidebarCollapsed, lastTab, density, skillsFilter };
}

export function loadUiPreferences(storage?: StorageLike | null): UiPreferences {
  const store = storage === undefined ? defaultStorage() : storage;
  if (!store) return { ...DEFAULT_UI_PREFERENCES };
  try {
    const raw = store.getItem(UI_PREFS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_UI_PREFERENCES };
    return sanitizePreferences(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_UI_PREFERENCES };
  }
}

export function saveUiPreferences(
  patch: Partial<UiPreferences>,
  storage?: StorageLike | null
): UiPreferences {
  const store = storage === undefined ? defaultStorage() : storage;
  const current = loadUiPreferences(store);
  const next = sanitizePreferences({ ...current, ...patch });
  if (store) {
    try {
      store.setItem(UI_PREFS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore quota/access errors in restricted browser contexts.
    }
  }
  return next;
}

/**
 * Return a new array with enabled items placed ahead of disabled items,
 * preserving relative order within each group.
 */
export function sortSkillsEnabledFirst<T extends { enabled: boolean }>(
  items: readonly T[]
): T[] {
  const enabled: T[] = [];
  const disabled: T[] = [];
  for (const item of items) {
    if (item.enabled) enabled.push(item);
    else disabled.push(item);
  }
  return [...enabled, ...disabled];
}
