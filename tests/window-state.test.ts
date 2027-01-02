import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MAIN_WINDOW_DEFAULT_HEIGHT,
  MAIN_WINDOW_DEFAULT_WIDTH,
  MAIN_WINDOW_MIN_HEIGHT,
  MAIN_WINDOW_MIN_WIDTH,
  WINDOW_STATE_FILENAME,
  loadWindowState,
  resolveWindowBounds,
  saveWindowState,
  type DisplayWorkArea,
} from "../src/electron/window-state.js";

const PRIMARY: DisplayWorkArea = { x: 0, y: 0, width: 1920, height: 1040 };
const SECONDARY: DisplayWorkArea = { x: 1920, y: 0, width: 1440, height: 900 };

describe("window-state", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses defaults when no saved state exists", () => {
    expect(resolveWindowBounds(null, [PRIMARY])).toEqual({
      width: MAIN_WINDOW_DEFAULT_WIDTH,
      height: MAIN_WINDOW_DEFAULT_HEIGHT,
    });
  });

  it("clamps saved size smaller than minimum dimensions", () => {
    expect(
      resolveWindowBounds({ width: 300, height: 200, x: 100, y: 100 }, [PRIMARY])
    ).toEqual({
      width: MAIN_WINDOW_MIN_WIDTH,
      height: MAIN_WINDOW_MIN_HEIGHT,
      x: 100,
      y: 100,
    });
  });

  it("preserves valid bounds on primary or secondary display", () => {
    expect(
      resolveWindowBounds(
        { width: 640, height: 700, x: 2000, y: 80, maximized: true },
        [PRIMARY, SECONDARY]
      )
    ).toEqual({
      width: 640,
      height: 700,
      x: 2000,
      y: 80,
      maximized: true,
    });
  });

  it("omits off-screen position when a monitor is disconnected", () => {
    expect(
      resolveWindowBounds({ width: 800, height: 600, x: 2400, y: 100 }, [PRIMARY])
    ).toEqual({
      width: 800,
      height: 600,
    });
  });

  it("clamps oversized bounds to the matched display workArea", () => {
    expect(
      resolveWindowBounds({ width: 3000, height: 2000, x: 1920, y: 0 }, [PRIMARY, SECONDARY])
    ).toEqual({
      width: 1440,
      height: 900,
      x: 1920,
      y: 0,
    });
  });

  it("round-trips saved window state and ignores corrupted files", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-win-state-"));
    tempDirs.push(dir);
    expect(loadWindowState(dir)).toBeNull();

    saveWindowState(dir, { width: 580, height: 620, x: 40, y: 60, maximized: true });
    expect(loadWindowState(dir)).toEqual({
      width: 580,
      height: 620,
      x: 40,
      y: 60,
      maximized: true,
    });

    fs.writeFileSync(path.join(dir, WINDOW_STATE_FILENAME), "{not-valid-json", "utf8");
    expect(loadWindowState(dir)).toBeNull();
  });
});
