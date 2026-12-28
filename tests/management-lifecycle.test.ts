import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HubService } from "../src/core/hub-service.js";
import type { ApprovalDecision, ApprovalPromptRequest, ApprovalPrompter } from "../src/approval/popup.js";

class NoopPrompter implements ApprovalPrompter {
  async ask(_request: ApprovalPromptRequest): Promise<ApprovalDecision> {
    return "deny";
  }
}

function listenLoopback(server: http.Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    server.once("error", onError);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", onError);
      const addr = server.address();
      resolve(typeof addr === "object" && addr ? addr.port : port);
    });
  });
}

function closeServerCleanly(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.on("error", () => undefined);
    try {
      server.closeAllConnections?.();
    } catch {
      // ignore cleanup errors
    }
    try {
      server.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

function forceCloseServer(server: http.Server): void {
  server.on("error", () => undefined);
  try {
    server.closeAllConnections?.();
  } catch {
    // ignore cleanup errors
  }
  try {
    server.close(() => undefined);
  } catch {
    // ignore cleanup errors
  }
}

function isPortConnectable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    const finish = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.setTimeout(2000, () => finish(false));
  });
}

async function reserveFreePort(occupiers: http.Server[]): Promise<number> {
  const dummy = http.createServer();
  occupiers.push(dummy);
  const port = await listenLoopback(dummy, 0);
  await closeServerCleanly(dummy);
  return port;
}

async function occupyLoopbackPort(occupiers: http.Server[]): Promise<number> {
  const dummy = http.createServer();
  occupiers.push(dummy);
  return listenLoopback(dummy, 0);
}

async function fetchOverview(port: number, token: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`http://127.0.0.1:${port}/management/v1/overview`, {
    headers: { authorization: `Bearer ${token}` },
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, body };
}

describe("本机管理入口启停生命周期一致性与并发保护", () => {
  const hubs: HubService[] = [];
  const tempDirs: string[] = [];
  const occupiers: http.Server[] = [];
  const trackedServers: http.Server[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const server of trackedServers.splice(0)) forceCloseServer(server);
    for (const server of occupiers.splice(0)) await closeServerCleanly(server);
    await Promise.allSettled(
      hubs.splice(0).map(async (hub) => {
        try {
          await hub.close();
        } catch {
          // 清理阶段忽略重复关闭异常
        }
      })
    );
    // 再兜一轮迟到 listen 句柄，避免红态复现时的泄漏句柄拖到后续用例。
    await new Promise((r) => setTimeout(r, 30));
    for (const server of trackedServers.splice(0)) forceCloseServer(server);
    for (const dir of tempDirs.splice(0)) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors
      }
    }
  });

  function createIsolatedHub(options: { managementPort?: number } = {}): { hub: HubService; stateDir: string; configPath: string; logs: Array<{ event: string; meta?: Record<string, unknown> }> } {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-mgmt-lifecycle-"));
    tempDirs.push(stateDir);
    const configPath = path.join(stateDir, "config.json");
    const logs: Array<{ event: string; meta?: Record<string, unknown> }> = [];
    const hub = new HubService({
      port: 0,
      stateDir,
      configPath,
      publicBaseUrl: null,
      managementPort: options.managementPort,
      prompter: new NoopPrompter(),
      defaultGlobalRoot: path.join(stateDir, "empty-skills"),
      mcpBridgeOptions: {
        discoveryHomeDir: path.join(stateDir, "eh"),
        discoveryAppDataDir: path.join(stateDir, "ea"),
      },
      log: (event, meta) => {
        logs.push({ event, meta });
      },
    });
    hubs.push(hub);
    return { hub, stateDir, configPath, logs };
  }

  function spyCreateServer(): ReturnType<typeof vi.spyOn> {
    const original = http.createServer;
    return vi.spyOn(http, "createServer").mockImplementation(function (this: unknown, ...args: unknown[]) {
      const server = (original as (...a: unknown[]) => http.Server).apply(this as object, args);
      trackedServers.push(server);
      return server;
    } as typeof http.createServer);
  }

  function readDiskManagementEnabled(configPath: string): unknown {
    const raw = fs.readFileSync(configPath, "utf8");
    return (JSON.parse(raw) as { managementEnabled?: unknown }).managementEnabled;
  }

  it("端口被占用导致开启失败时不落启用配置、推送真实快照并在释放端口后恢复启停", { timeout: 20_000 }, async () => {
    const { hub, configPath } = createIsolatedHub();
    const issued = hub.createManagementToken({
      label: "本机诊断助手",
      capabilities: ["environment:read"],
      allowedProjectIds: null,
      ttlMinutes: 60,
    });
    const token = issued.token;
    const tokensBefore = hub.managementAuthStore.listSummaries().map((t) => ({ id: t.id, state: t.state }));
    const authFile = path.join(hub.stateDir, "management-auth.json");
    const authBytesBefore = fs.existsSync(authFile) ? fs.readFileSync(authFile) : null;

    expect(hub.isManagementEnabled()).toBe(false);
    expect(readDiskManagementEnabled(configPath)).toBe(false);

    const busyPort = await occupyLoopbackPort(occupiers);
    let stateChanges = 0;
    hub.on("state-changed", () => {
      stateChanges += 1;
    });
    const countBefore = stateChanges;

    await expect(hub.setManagementEnabled(true, busyPort)).rejects.toThrow();

    expect(hub.isManagementEnabled()).toBe(false);
    const failedSnap = hub.getSnapshot(false);
    expect(failedSnap.management.enabled).toBe(false);
    expect(failedSnap.management.listening).toBe(false);
    expect(failedSnap.management.activePort).toBeNull();
    expect(readDiskManagementEnabled(configPath)).toBe(false);
    expect(fs.readFileSync(configPath, "utf8")).not.toMatch(/"managementEnabled"\s*:\s*true/);
    expect(stateChanges).toBeGreaterThan(countBefore);
    expect(hub.managementAuthStore.listSummaries().map((t) => ({ id: t.id, state: t.state }))).toEqual(tokensBefore);
    if (authBytesBefore) {
      expect(fs.readFileSync(authFile).equals(authBytesBefore)).toBe(true);
    }

    // 释放被占用端口后重试同一端口可正常开启、鉴权访问 200，停用立即 503 且保留套接字可复用。
    await closeServerCleanly(occupiers.pop()!);
    const bound = await hub.setManagementEnabled(true, busyPort);
    expect(bound).toBe(busyPort);
    expect(hub.getSnapshot(false).management).toMatchObject({
      enabled: true,
      listening: true,
      activePort: busyPort,
    });
    expect(readDiskManagementEnabled(configPath)).toBe(true);
    expect((await fetchOverview(busyPort, token)).status).toBe(200);

    await hub.setManagementEnabled(false);
    const disabledRes = await fetchOverview(busyPort, token);
    expect(disabledRes.status).toBe(503);
    expect(disabledRes.body.error).toBe("management_disabled");
    expect(hub.getSnapshot(false).management.enabled).toBe(false);
    expect(readDiskManagementEnabled(configPath)).toBe(false);
    expect(await isPortConnectable(busyPort)).toBe(true);

    const reopenedPort = await hub.setManagementEnabled(true, busyPort);
    expect(reopenedPort).toBe(busyPort);
    expect((await fetchOverview(busyPort, token)).status).toBe(200);

    await hub.close();
    expect(hub.getSnapshot(false).management.listening).toBe(false);
    expect(await isPortConnectable(busyPort)).toBe(false);
  });

  it("并发多次开启在随机与固定端口下只监听一次且交错开关按提交顺序串行落定", { timeout: 20_000 }, async () => {
    // A. port: 0 随机端口并发开启：全部 resolve 同一端口，http.createServer 只调用一次。
    const { hub: randomHub, logs: randomLogs } = createIsolatedHub({ managementPort: 0 });
    const spyRandom = spyCreateServer();
    const results = await Promise.all([
      randomHub.setManagementEnabled(true, 0),
      randomHub.setManagementEnabled(true, 0),
      randomHub.setManagementEnabled(true, 0),
    ]);
    expect(results.every((p) => Number.isInteger(p) && p > 0)).toBe(true);
    expect(new Set(results).size).toBe(1);
    expect(spyRandom).toHaveBeenCalledTimes(1);
    expect(randomLogs.filter((l) => l.event === "management.http.listening")).toHaveLength(1);

    const randomToken = randomHub.createManagementToken({
      label: "并发随机端口",
      capabilities: ["environment:read"],
      allowedProjectIds: null,
      ttlMinutes: 60,
    }).token;
    expect((await fetchOverview(results[0]!, randomToken)).status).toBe(200);
    // 已监听后幂等复用，不再新建 server。
    const again = await randomHub.setManagementEnabled(true, 0);
    expect(again).toBe(results[0]);
    expect(spyRandom).toHaveBeenCalledTimes(1);
    spyRandom.mockRestore();

    // B. 固定空闲端口并发开启：全部 resolve 且不报 EADDRINUSE。
    const { hub: fixedHub } = createIsolatedHub();
    const freePort = await reserveFreePort(occupiers);
    const spyFixed = spyCreateServer();
    const fixedResults = await Promise.all([
      fixedHub.setManagementEnabled(true, freePort),
      fixedHub.setManagementEnabled(true, freePort),
      fixedHub.setManagementEnabled(true, freePort),
    ]);
    expect(fixedResults).toEqual([freePort, freePort, freePort]);
    expect(spyFixed).toHaveBeenCalledTimes(1);

    const fixedToken = fixedHub.createManagementToken({
      label: "并发固定端口",
      capabilities: ["environment:read"],
      allowedProjectIds: null,
      ttlMinutes: 60,
    }).token;
    expect((await fetchOverview(freePort, fixedToken)).status).toBe(200);

    // C. 交错开关严格按提交顺序执行，最终状态等于最后一个调用。
    await Promise.all([
      fixedHub.setManagementEnabled(true, freePort),
      fixedHub.setManagementEnabled(false),
      fixedHub.setManagementEnabled(true, freePort),
    ]);
    expect(fixedHub.isManagementEnabled()).toBe(true);
    expect(fixedHub.getSnapshot(false).management).toMatchObject({
      enabled: true,
      listening: true,
      activePort: freePort,
    });
    expect((await fetchOverview(freePort, fixedToken)).status).toBe(200);

    await Promise.all([
      fixedHub.setManagementEnabled(true, freePort),
      fixedHub.setManagementEnabled(false),
      fixedHub.setManagementEnabled(true, freePort),
      fixedHub.setManagementEnabled(false),
    ]);
    expect(fixedHub.isManagementEnabled()).toBe(false);
    expect(fixedHub.getSnapshot(false).management.enabled).toBe(false);
    expect(readDiskManagementEnabled(fixedHub.configStore.getConfigPath())).toBe(false);
    expect((await fetchOverview(freePort, fixedToken)).status).toBe(503);
    // 串行链内只复用同一监听套接字，不重复创建 server。
    expect(spyFixed).toHaveBeenCalledTimes(1);

    // D. 链中一次失败不污染后续排队的开关调用（在未持有监听套接字的新实例上验证真实绑定失败）。
    const { hub: chainHub, configPath: chainConfigPath } = createIsolatedHub();
    const chainFreePort = await reserveFreePort(occupiers);
    const busyPort = await occupyLoopbackPort(occupiers);
    const failing = chainHub.setManagementEnabled(true, busyPort);
    const following = chainHub.setManagementEnabled(true, chainFreePort);
    await expect(failing).rejects.toThrow();
    await expect(following).resolves.toBe(chainFreePort);
    expect(chainHub.isManagementEnabled()).toBe(true);
    expect(readDiskManagementEnabled(chainConfigPath)).toBe(true);
    const chainToken = chainHub.createManagementToken({
      label: "串行链恢复",
      capabilities: ["environment:read"],
      allowedProjectIds: null,
      ttlMinutes: 60,
    }).token;
    expect((await fetchOverview(chainFreePort, chainToken)).status).toBe(200);
  });

  it("close 与进行中开启并发交错时不泄漏监听套接字且关闭后拒绝重新拉起", { timeout: 20_000 }, async () => {
    spyCreateServer();

    for (const delayMs of [0, 2, 10]) {
      const { hub } = createIsolatedHub();
      const freePort = await reserveFreePort(occupiers);

      const enabling = hub.setManagementEnabled(true, freePort);
      let closing: Promise<void>;
      if (delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
        closing = hub.close();
      } else {
        closing = hub.close();
      }

      const settled = await Promise.allSettled([enabling, closing]);
      expect(settled[1]?.status).toBe("fulfilled");
      expect(hub.getSnapshot(false).management.listening).toBe(false);
      expect(hub.getSnapshot(false).management.activePort).toBeNull();
      expect(await isPortConnectable(freePort)).toBe(false);

      // close 已开始后再次请求开启必须拒绝，不得重新绑定端口。
      await expect(hub.setManagementEnabled(true, freePort)).rejects.toThrow();
      expect(await isPortConnectable(freePort)).toBe(false);
      expect(hub.getSnapshot(false).management.listening).toBe(false);
    }

    // 单独验证正常开启后再 close：端口监听完全释放。
    const { hub: normalHub } = createIsolatedHub();
    const normalPort = await reserveFreePort(occupiers);
    await normalHub.setManagementEnabled(true, normalPort);
    expect(await isPortConnectable(normalPort)).toBe(true);
    await normalHub.close();
    expect(normalHub.getSnapshot(false).management.listening).toBe(false);
    expect(await isPortConnectable(normalPort)).toBe(false);
  });

  it("开机自启按已保存意图尝试监听并在端口占用时记日志降级、非布尔开关参数拒绝", { timeout: 20_000 }, async () => {
    const { hub, configPath, logs } = createIsolatedHub();
    await expect(hub.setManagementEnabled("true" as unknown as boolean)).rejects.toThrow("管理入口开关必须是布尔值");
    expect(hub.isManagementEnabled()).toBe(false);
    expect(readDiskManagementEnabled(configPath)).toBe(false);

    // 模拟上次正常退出前已持久化 managementEnabled: true，本次开机目标端口被其他进程占用。
    const busyPort = await occupyLoopbackPort(occupiers);
    hub.configStore.update({ managementEnabled: true, managementPort: busyPort });

    const startedPort = await hub.start();
    expect(startedPort).toBeGreaterThan(0);
    expect(hub.isManagementEnabled()).toBe(true);
    expect(hub.getSnapshot(false).management).toMatchObject({ enabled: true, listening: false });
    expect(logs.some((l) => l.event === "management.http.start_failed")).toBe(true);
    expect(await isPortConnectable(busyPort)).toBe(true); // 占用方仍在监听，非本 hub

    // 释放占用后交互式开启可复用同一自启意图完成绑定（调用 portOverride 为 busyPort）。
    await closeServerCleanly(occupiers.pop()!);
    const bound = await hub.setManagementEnabled(true, busyPort);
    expect(bound).toBe(busyPort);
    expect(hub.getSnapshot(false).management).toMatchObject({
      enabled: true,
      listening: true,
      activePort: busyPort,
    });
    await hub.close();
    expect(await isPortConnectable(busyPort)).toBe(false);
  });
});
