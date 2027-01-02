import { BrowserWindow, globalShortcut, screen } from "electron";
import { fileURLToPath } from "node:url";
import type { HubService } from "../core/hub-service.js";
import { desktopCapsuleText, registerDesktopStop } from "./desktop-capsule-policy.js";

export const capsuleHtml = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
*{box-sizing:border-box}body{margin:0;padding:9px 12px 9px 16px;background:#15263a;color:white;font:14px system-ui;display:flex;align-items:center;justify-content:space-between;height:76px;border-radius:18px}
time{color:#8cf1cf;font-weight:700;margin-left:10px;font-variant-numeric:tabular-nums}
small{display:block;margin-top:5px;color:#d4e0ef}
button{font:600 14px system-ui;border:none;border-radius:12px;color:white;background:#bf2939;padding:12px 15px;cursor:pointer}button:hover{background:#e43842}
</style><div><strong></strong><time></time><small></small></div><button></button>`;

export function attachDesktopCapsule(hub: HubService) {
  let win: BrowserWindow | undefined;
  let key: string | null = null;
  let ready = false;
  const stop = () => hub.emergencyStopDesktop();
  const clear = () => {
    if (key) globalShortcut.unregister(key);
    key = null;
    const previous = win;
    win = undefined;
    ready = false;
    previous?.destroy();
  };
  const update = () => {
    const grant = hub.getDesktopPermissions().grant;
    if (!grant) return clear();
    if (!win) {
      const { x, y, width } = screen.getPrimaryDisplay().workArea;
      const current = new BrowserWindow({
        width: 388, height: 76, x: x + width - 404, y: y + 16, show: false,
        frame: false, focusable: false, resizable: false, transparent: true,
        skipTaskbar: true, alwaysOnTop: true, hasShadow: false,
        webPreferences: {
          sandbox: true, contextIsolation: true, nodeIntegration: false,
          preload: fileURLToPath(new URL("./desktop-capsule-preload.cjs", import.meta.url)),
        },
      });
      win = current;
      current.setIgnoreMouseEvents(true, { forward: true });
      current.setContentProtection(true);
      current.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      current.webContents.on("will-navigate", event => event.preventDefault());
      current.webContents.ipc.on("capsule:pointer", (_event, inside) => {
        if (win === current) current.setIgnoreMouseEvents(inside !== true, { forward: true });
      });
      current.webContents.ipc.on("capsule:stop", () => { if (win === current) stop(); });
      current.once("closed", () => {
        if (win === current) { win = undefined; stop(); }
      });
      const fail = () => { if (win === current) stop(); };
      current.webContents.once("render-process-gone", fail);
      current.webContents.once("preload-error", fail);
      key = registerDesktopStop((hotkey, action) => globalShortcut.register(hotkey, action), stop);
      void current.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(capsuleHtml)).then(() => {
        if (win !== current) return;
        ready = true;
        update();
        if (win === current) current.showInactive();
      }, fail);
    }
    if (ready) win.webContents.send("capsule:update", {
      ...desktopCapsuleText(hub.getResolvedLocale(), key), expiresAt: grant.expiresAt,
    });
  };
  hub.on("state-changed", update);
  update();
  return () => {
    hub.off("state-changed", update);
    clear();
  };
}
