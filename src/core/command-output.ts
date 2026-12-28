import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizePathKey } from "../approval/store.js";

const PREVIEW_BYTES = 32 * 1024;
export const COMMAND_OUTPUT_PREVIEW_BYTES = PREVIEW_BYTES;
export const COMMAND_LOG_MAX_BYTES = 8 * 1024 * 1024;
export const COMMAND_TIMEOUT_MIN_SECONDS = 5;
export const COMMAND_TIMEOUT_MAX_SECONDS = 120;
export const COMMAND_TIMEOUT_DEFAULT_SECONDS = 30;
const LOG_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const LOG_MAX_COUNT = 32;
const outputRoot = path.join(os.tmpdir(), "gemini-web-mcp-output");
const logName = /^command-[0-9a-f-]{36}\.log$/;
const active = new Set<string>();
const published = new Map<string, { owner: object; ino: number; dev: number }>();

function cleanupLogs(): void {
  try {
    if (!fs.lstatSync(outputRoot).isDirectory()) return;
    const canonicalRoot = fs.realpathSync(outputRoot);
    const logs = fs.readdirSync(canonicalRoot).filter(name => logName.test(name)).flatMap(name => {
      const file = path.join(canonicalRoot, name);
      try {
        const stat = fs.lstatSync(file);
        return stat.isFile() && !active.has(normalizePathKey(file)) ? [{ file, time: stat.mtimeMs }] : [];
      } catch { return []; }
    }).sort((a, b) => b.time - a.time);
    for (const [index, log] of logs.entries()) {
      if (index < LOG_MAX_COUNT && Date.now() - log.time < LOG_MAX_AGE_MS) continue;
      try {
        fs.unlinkSync(log.file);
        published.delete(normalizePathKey(log.file));
      } catch { /* Best effort; retry on the next cleanup. */ }
    }
    for (const file of published.keys()) {
      if (!fs.existsSync(file)) published.delete(file);
    }
  } catch { /* Directory may not exist yet. */ }
}

const cleanupTimer = setInterval(cleanupLogs, 60 * 60 * 1000);
cleanupTimer.unref();

/** Only a log created by this hub and still referring to the original file is auto-readable. */
export function isCommandOutputFile(file: string, owner: object): boolean {
  const entry = published.get(normalizePathKey(file));
  if (!entry || entry.owner !== owner) return false;
  try {
    const stat = fs.lstatSync(file);
    return stat.isFile() && stat.ino === entry.ino && stat.dev === entry.dev &&
      Date.now() - stat.mtimeMs < LOG_MAX_AGE_MS;
  } catch { return false; }
}

class OutputCapture {
  private tail = Buffer.alloc(0);
  private total = 0;
  private written = 0;
  private fd?: number;
  private file?: string;
  private logError?: string;

  add(chunk: Buffer): void {
    if (this.total + chunk.length > PREVIEW_BYTES && !this.file && !this.logError) {
      try {
        fs.mkdirSync(outputRoot, { recursive: true, mode: 0o700 });
        if (!fs.lstatSync(outputRoot).isDirectory()) throw new Error("输出目录不是普通目录");
        const file = path.join(fs.realpathSync(outputRoot), `command-${randomUUID()}.log`);
        this.fd = fs.openSync(file, "wx", 0o600);
        this.file = file;
        active.add(normalizePathKey(file));
        this.write(this.tail);
      } catch (error) { this.logError = (error as Error).message; }
    }
    this.write(chunk);
    this.total += chunk.length;
    const combined = Buffer.concat([this.tail, chunk]);
    this.tail = Buffer.from(combined.subarray(Math.max(0, combined.length - PREVIEW_BYTES)));
  }

  private write(chunk: Buffer): void {
    if (this.fd === undefined || this.logError) return;
    try {
      const limit = Math.min(chunk.length, COMMAND_LOG_MAX_BYTES - this.written);
      let offset = 0;
      while (offset < limit) {
        const count = fs.writeSync(this.fd, chunk, offset, limit - offset);
        if (!count) throw new Error("输出日志写入失败");
        offset += count;
        this.written += count;
      }
    } catch (error) { this.logError = (error as Error).message; }
  }

  finish(owner?: object) {
    if (this.fd !== undefined) {
      try {
        const stat = fs.fstatSync(this.fd);
        if (owner && this.file) published.set(normalizePathKey(this.file), { owner, ino: stat.ino, dev: stat.dev });
      } finally {
        fs.closeSync(this.fd);
        if (this.file) active.delete(normalizePathKey(this.file));
      }
    }
    let start = 0;
    if (this.total > PREVIEW_BYTES) {
      while (start < this.tail.length && (this.tail[start] & 0xc0) === 0x80) start++;
    }
    return {
      text: this.tail.subarray(start).toString("utf8"),
      truncated: this.total > PREVIEW_BYTES,
      logPath: this.file,
      logTruncated: this.file ? this.written < this.total : undefined,
      logError: this.logError,
    };
  }
}

export interface ShellInvocation {
  program: string;
  args: string[];
}

/**
 * Single source of truth for the shell used by run_command. The runtime environment
 * probe calls this too, so it reports the interpreter that really runs commands.
 */
export function buildShellInvocation(
  command: string,
  platform: NodeJS.Platform = process.platform
): ShellInvocation {
  if (platform !== "win32") {
    return { program: "sh", args: ["-lc", command] };
  }
  const script = [
    "$utf8 = New-Object System.Text.UTF8Encoding($false)",
    "[Console]::InputEncoding = $utf8",
    "[Console]::OutputEncoding = $utf8",
    "$OutputEncoding = $utf8",
    "$env:PYTHONUTF8 = '1'",
    "$env:PYTHONIOENCODING = 'utf-8'",
    command,
    "if ($?) { exit 0 } elseif ($LASTEXITCODE) { exit $LASTEXITCODE } else { exit 1 }",
  ].join("\n");
  return {
    program: "powershell.exe",
    args: [
      "-NoProfile",
      "-NonInteractive",
      "-OutputFormat",
      "Text",
      "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64"),
    ],
  };
}

export async function executeShellCommandSafe(
  canonicalCwd: string,
  command: string,
  timeoutSec = COMMAND_TIMEOUT_DEFAULT_SECONDS,
  signal?: AbortSignal,
  owner?: object,
) {
  const started = Date.now();
  const windows = process.platform === "win32";
  const invocation = buildShellInvocation(command, process.platform);
  const stdout = new OutputCapture();
  const stderr = new OutputCapture();
  let timedOut = false;
  let aborted = Boolean(signal?.aborted);
  let exitCode: number | null = null;
  let terminationError: string | undefined;
  cleanupLogs();
  if (!aborted) {
    const child = spawn(invocation.program, invocation.args, {
      cwd: canonicalCwd, windowsHide: true, detached: !windows,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (chunk: Buffer) => stdout.add(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.add(chunk));
    let killing: Promise<void> | undefined;
    const killTree = () => {
      if (killing || !child.pid) return;
      if (windows) {
        killing = new Promise<void>(resolve => {
          execFile("taskkill.exe", ["/T", "/F", "/PID", String(child.pid)], { windowsHide: true, timeout: 10000 }, error => {
            if (error) {
              terminationError = error.message;
              child.kill();
              child.stdout.destroy();
              child.stderr.destroy();
            }
            resolve();
          });
        });
      } else {
        try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
        killing = Promise.resolve();
      }
    };
    const abort = () => { aborted = true; killTree(); };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, Math.min(Math.max(timeoutSec, COMMAND_TIMEOUT_MIN_SECONDS), COMMAND_TIMEOUT_MAX_SECONDS) * 1000);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    try {
      exitCode = await new Promise<number | null>(resolve => {
        child.once("error", error => stderr.add(Buffer.from(error.message)));
        child.once("close", code => resolve(code));
      });
      await killing;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }
  const out = stdout.finish(owner);
  const err = stderr.finish(owner);
  cleanupLogs();
  return {
    cwd: canonicalCwd, command, exitCode, timedOut, aborted, durationMs: Date.now() - started,
    terminationError,
    stdout: out.text, stderr: err.text,
    stdoutTruncated: out.truncated, stderrTruncated: err.truncated,
    stdoutLogPath: out.logPath, stderrLogPath: err.logPath,
    stdoutLogTruncated: out.logTruncated, stderrLogTruncated: err.logTruncated,
    stdoutLogError: out.logError, stderrLogError: err.logError,
  };
}
