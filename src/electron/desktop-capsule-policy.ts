import { translate, type ResolvedLocale } from "../core/i18n.js";

export function registerDesktopStop(register: (key: string, stop: () => void) => boolean, stop: () => void) {
  for (const key of ["Control+Alt+Shift+F12", "Control+Alt+Shift+F11"]) {
    try {
      if (register(key, stop)) return key;
    } catch {
      // The other accelerator may still be available.
    }
  }
  return null;
}

export function desktopCapsuleText(locale: ResolvedLocale, key: string | null) {
  return {
    title: translate(locale, "desktop.capsule.title"),
    stop: translate(locale, "desktop.capsule.stop"),
    hint: key?.replace("Control", "Ctrl") ?? translate(locale, "desktop.capsule.noKey"),
  };
}
