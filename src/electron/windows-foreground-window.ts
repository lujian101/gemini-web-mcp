import { execFile } from "node:child_process";
import path from "node:path";

interface ForegroundWindow {
  pid: number;
  processName: string;
  title: string;
}

// Constant script. Request arguments and window titles never become shell code.
const query = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class HubForegroundWindow {
  [DllImport("user32.dll")]
  public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")]
  public static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
  [DllImport("user32.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
  public static extern int GetWindowTextW(IntPtr window, StringBuilder title, int capacity);
}
'@
$window = [HubForegroundWindow]::GetForegroundWindow()
if ($window -eq [IntPtr]::Zero) { exit 1 }
[uint32]$owner = 0
if ([HubForegroundWindow]::GetWindowThreadProcessId($window, [ref]$owner) -eq 0 -or $owner -eq 0) { exit 1 }
$process = Get-Process -Id $owner
$title = [System.Text.StringBuilder]::new(32768)
if ([HubForegroundWindow]::GetWindowTextW($window, $title, $title.Capacity) -le 0) { exit 1 }
if ([HubForegroundWindow]::GetForegroundWindow() -ne $window) { exit 1 }
@{ pid = $owner; processName = $process.ProcessName; title = $title.ToString() } | ConvertTo-Json -Compress
`;
const encodedQuery = Buffer.from(query, "utf16le").toString("base64");

export function readWindowsForegroundWindow(): Promise<ForegroundWindow | null> {
  const systemRoot = process.env.SystemRoot;
  if (process.platform !== "win32" || !systemRoot) return Promise.resolve(null);
  const executable = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return new Promise(resolve => {
    execFile(executable, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encodedQuery], {
      windowsHide: true, timeout: 3000, maxBuffer: 256 * 1024, encoding: "utf8",
    }, (error, stdout) => {
      if (error) return resolve(null);
      try {
        const value = JSON.parse(stdout) as Partial<ForegroundWindow>;
        if (!Number.isSafeInteger(value.pid) || typeof value.processName !== "string" ||
            !value.processName.trim() || typeof value.title !== "string" || !value.title.trim()) {
          return resolve(null);
        }
        resolve(value as ForegroundWindow);
      } catch {
        resolve(null);
      }
    });
  });
}
