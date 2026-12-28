import { fileURLToPath } from "node:url";
import { nativeImage, type NativeImage } from "electron";

export type TrayVisualState = "running" | "paused" | "prompting";

const COLORS: Record<TrayVisualState, [number, number, number]> = {
  running: [16, 185, 129], // Emerald
  paused: [245, 158, 11], // Amber
  prompting: [59, 130, 246], // Bright blue
};

const iconPath = fileURLToPath(new URL("../../build/icon.png", import.meta.url));

export function createTrayIcon(state: TrayVisualState): NativeImage {
  const size = 32;
  const buf = nativeImage.createFromPath(iconPath).resize({ width: size, height: size }).toBitmap();
  const [r, g, b] = COLORS[state];
  // Electron 在 Windows 使用预乘 BGRA 位图，右下角保留深色描边。
  for (let y = 17; y < size; y++) {
    for (let x = 17; x < size; x++) {
      const distance = Math.hypot(x - 24.5, y - 24.5);
      if (distance > 7) continue;
      buf.set(distance <= 5.5 ? [b, g, r, 255] : [35, 25, 21, 255], (y * size + x) * 4);
    }
  }
  return nativeImage.createFromBitmap(buf, { width: size, height: size });
}
