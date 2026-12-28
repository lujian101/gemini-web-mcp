import { fileURLToPath } from "node:url";
import { HubService, type HubServiceOptions } from "./core/hub-service.js";

export { HubService };

export async function startProbeServer(opts: HubServiceOptions = {}) {
  const hub = new HubService(opts);
  const port = await hub.start();
  void hub.probeRuntimeEnvironment().catch(() => undefined);
  void hub.probeToolchain().catch(() => undefined);
  return {
    app: hub.app,
    host: hub.host,
    port,
    stateDir: hub.stateDir,
    publicBaseUrl: hub.publicBaseUrl,
    adminToken: hub.adminToken,
    authStore: hub.authStore,
    pairing: hub.pairing,
    projectStore: hub.projectStore,
    hub,
    close: () => hub.close(),
  };
}

async function main(): Promise<void> {
  const rawPort = process.env.PORT ? Number(process.env.PORT) : undefined;
  const port = rawPort !== undefined && Number.isFinite(rawPort) && rawPort >= 0 ? rawPort : undefined;
  const hub = new HubService({ port });
  await hub.start();
  void hub.probeRuntimeEnvironment().catch(() => undefined);
  void hub.probeToolchain().catch(() => undefined);
  const initialPair = hub.createPairingWindow(10 * 60_000);

  const localUrl = `http://${hub.host}:${hub.port}`;
  const mcpUrl = hub.publicBaseUrl ? `${hub.publicBaseUrl}/mcp` : `${localUrl}/mcp`;

  console.log("");
  console.log("============================================================");
  console.log("  gemini-web-mcp 无头服务模式已启动");
  console.log("============================================================");
  console.log(`  本机监听地址 : ${localUrl}`);
  console.log(`  公网 MCP URL : ${mcpUrl}`);
  console.log(`  一次性配对码 : ${initialPair.code}  (有效期 10 分钟)`);
  console.log(`  状态保存目录 : ${hub.stateDir}`);
  console.log("------------------------------------------------------------");
  console.log("  若配对码过期，可在本机调用以下接口生成新配对码:");
  console.log(
    `  curl.exe -X POST ${localUrl}/admin/pair -H "Authorization: Bearer ${hub.adminToken}"`
  );
  console.log("============================================================");
  console.log("");

  const shutdown = (): void => {
    void hub.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

const isMain = process.argv[1] && pathCompare(process.argv[1], fileURLToPath(import.meta.url));
if (isMain) {
  main().catch((err) => {
    console.error("Failed to start headless hub server:", err);
    process.exit(1);
  });
}

function pathCompare(a: string, b: string): boolean {
  if (process.platform === "win32") {
    return a.toLowerCase() === b.toLowerCase();
  }
  return a === b;
}
