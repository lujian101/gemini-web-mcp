import { describe, expect, it } from "vitest";
import {
  DEFAULT_UI_PREFERENCES,
  UI_PREFS_STORAGE_KEY,
  loadUiPreferences,
  saveUiPreferences,
  sortSkillsEnabledFirst,
  type StorageLike,
} from "../renderer/src/utils/uiPreferences.js";

function createMemoryStorage(): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

describe("uiPreferences", () => {
  it("returns defaults when storage is absent or empty", () => {
    expect(loadUiPreferences(null)).toEqual(DEFAULT_UI_PREFERENCES);
    expect(loadUiPreferences(createMemoryStorage())).toEqual(DEFAULT_UI_PREFERENCES);
  });

  it("persists partial updates without clobbering existing fields", () => {
    const storage = createMemoryStorage();
    saveUiPreferences({ sidebarCollapsed: true, lastTab: "skills" }, storage);
    saveUiPreferences({ skillsFilter: "enabled", density: 0 }, storage);

    expect(loadUiPreferences(storage)).toEqual({
      sidebarCollapsed: true,
      lastTab: "skills",
      density: 0,
      skillsFilter: "enabled",
    });
  });

  it("falls back safely on corrupted JSON or invalid field values", () => {
    const storage = createMemoryStorage();
    storage.setItem(UI_PREFS_STORAGE_KEY, "{bad-json");
    expect(loadUiPreferences(storage)).toEqual(DEFAULT_UI_PREFERENCES);

    storage.setItem(
      UI_PREFS_STORAGE_KEY,
      JSON.stringify({
        sidebarCollapsed: "yes",
        lastTab: "nonexistent",
        density: 9,
        skillsFilter: "unknown",
      })
    );
    expect(loadUiPreferences(storage)).toEqual(DEFAULT_UI_PREFERENCES);
  });

  it("sorts enabled skills before disabled skills without mutating order", () => {
    const input = [
      { name: "alpha", enabled: false },
      { name: "beta", enabled: true },
      { name: "gamma", enabled: false },
      { name: "delta", enabled: true },
    ];
    const sorted = sortSkillsEnabledFirst(input);
    expect(sorted.map((s) => s.name)).toEqual(["beta", "delta", "alpha", "gamma"]);
    expect(input.map((s) => s.name)).toEqual(["alpha", "beta", "gamma", "delta"]);
  });
});
