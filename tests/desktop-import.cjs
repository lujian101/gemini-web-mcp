// Run after pnpm build using pnpm exec electron tests/desktop-import.cjs.
// This harness mounts the compiled renderer and preload against a temporary hub.
// No HTTP listener, real discovery directory, pairing, or upstream process is used.
const { app, ipcMain, BrowserWindow } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { pathToFileURL } = require("node:url");
const { setTimeout: delay } = require("node:timers/promises");

const root = path.resolve(__dirname, "..");
const folder = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-desktop-test-"));
app.setPath("userData", path.join(folder, "profile"));
app.disableHardwareAcceleration();

async function check() {
  const load = (name) => import(pathToFileURL(path.join(root, "dist", "core", name + ".js")).href);
  const { HubService } = await load("hub-service");
  const { planBridgeImport } = await load("bridge-import");
  const project = path.join(folder, "DemoProject");
  fs.mkdirSync(project);
  const source = path.join(folder, ".claude.json");
  const text = JSON.stringify({
    mcpServers: {
      files: { command: "node", args: ["files.js"] },
      notes: { command: "node", args: ["new.js"] },
      docs: { url: "https://docs.example.org/mcp" },
      calendar: { url: "https://calendar.example.org/mcp" },
      search: { url: "https://search.example.org/mcp", bearer_token_env_var: "SEARCH_KEY" },
    },
  });
  fs.writeFileSync(source, text);
  const hub = new HubService({
    stateDir: folder,
    configPath: path.join(folder, "config.json"),
    publicBaseUrl: null,
    systemLocale: "zh-CN",
    defaultGlobalRoot: path.join(folder, "skills"),
    mcpBridgeOptions: { discoveryHomeDir: folder, discoveryAppDataDir: folder },
  });
  hub.projectStore.addProject(project);
  await hub.probeRuntimeEnvironment(true);
  const manager = hub.mcpBridge;
  for (const name of ["files", "notes"]) {
    manager.addServer({ id: name, name, command: "node", transport: "stdio", args: [name + ".js"] });
  }
  // Fail the second item exactly once, after the preceding row was persisted.
  let failOnce = true;
  const save = manager.save.bind(manager);
  manager.save = (records) => {
    if (failOnce && records.length === 4) {
      failOnce = false;
      throw new Error("simulated write error");
    }
    return save(records);
  };
  const commits = [];
  ipcMain.handle("approval:resize", () => true);
  ipcMain.handle("hub:desktop-control-probe", () => "available");
  ipcMain.handle("hub:get-snapshot", () => hub.getSnapshot(false));
  ipcMain.handle("hub:get-locale", () => hub.getSnapshot(false).resolvedLocale);
  ipcMain.handle("hub:get-context-preview", (_evt, target) => {
    if (!target || typeof target !== "object") return null;
    if (target.kind === "global") return hub.previewContext({ kind: "global" });
    if (target.kind === "project" && typeof target.projectId === "string" && target.projectId.trim()) {
      return hub.previewContext({ kind: "project", projectId: target.projectId });
    }
    if (target.kind === "directory" && typeof target.rootPath === "string" && target.rootPath.trim()) {
      return hub.previewContext({ kind: "directory", rootPath: target.rootPath });
    }
    return null;
  });
  ipcMain.handle("hub:update-config", (_, patch) => {
    try {
      const updated = hub.updateConfig(patch);
      return { ok: true, config: updated, snapshot: hub.getSnapshot(false) };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  });
  ipcMain.handle("hub:mcp-bridge-plan", (_, request) => {
    if (request.commit) commits.push(request.commit);
    return planBridgeImport(manager, request, [project]);
  });
  const window = new BrowserWindow({
    width: 1066,
    height: 703,
    useContentSize: true,
    show: false,
    webPreferences: {
      preload: path.join(root, "dist/electron/preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  const web = window.webContents;
  const consoleErrors = [];
  web.on("console-message", (_event, level, message) => {
    if (level >= 3) consoleErrors.push(message);
  });
  hub.on("state-changed", () => web.send("hub:snapshot", hub.getSnapshot(false)));
  await window.loadFile(path.join(root, "dist-renderer/index.html"));
  const run = (fn, ...args) => web.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`);
  async function waitFor(fn, ...args) {
    for (let n = 0; n < 100; n++) {
      if (await run(fn, ...args)) return;
      await delay(50);
    }
    throw new Error("Expected UI state: " + fn + " " + args.join(" "));
  }
  const click = (label) =>
    waitFor((text) => {
      const button = [...document.querySelectorAll("button")].find(
        (b) => b.innerText.includes(text) && !b.disabled && b.getClientRects().length,
      );
      if (!button) return false;
      button.click();
      return true;
    }, label);
  const visible = (label) => waitFor((text) => document.body.innerText.includes(text), label);
  const clickBar = (label) =>
    waitFor((text) => {
      const bar = [...document.querySelectorAll(".collapse-card-bar, .project-section-bar, .onboarding-toggle")].find(
        (el) => el.innerText.includes(text) && el.getClientRects().length,
      );
      if (!bar) return false;
      bar.click();
      return true;
    }, label);
  const englishNoCjk = async (label) => {
    const offending = await run(() => {
      const clone = document.body.cloneNode(true);
      for (const el of clone.querySelectorAll(".locale-select, option, script, style")) el.remove();
      const match = (clone.textContent || "").match(/[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]+/g);
      return match ? [...new Set(match)].slice(0, 8) : [];
    });
    assert.deepEqual(offending, [], `English ${label} should not contain untranslated Chinese`);
  };
  const fill = (selector, value) =>
    waitFor(
      (sel, input) => {
        const field = document.querySelector(sel);
        if (!field) return false;
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value").set.call(field, input);
        field.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      },
      selector,
      value,
    );

  await waitFor(() => document.querySelector(".brand img")?.naturalWidth > 0);
  await run(() => {
    const select = document.querySelector(".locale-select");
    select.value = "en-US";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await visible("Workbench");
  await waitFor(
    () =>
      document.querySelector(".brand-sub")?.textContent?.startsWith("Local hub") &&
      document.title === "Gemini Web MCP Hub",
  );
  assert.equal(hub.getSnapshot(false).config.locale, "en-US");
  await run(() => {
    const select = document.querySelector(".locale-select");
    select.value = "system";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await visible("工作台");
  await waitFor(() => document.title === "Gemini Web MCP 管理中枢");
  // English pass over the migrated views (hub/projects/security + quota card):
  // no horizontal overflow at the default and minimum window sizes.
  await run(() => {
    const select = document.querySelector(".locale-select");
    select.value = "en-US";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await visible("Workbench");
  const englishNoHorizontalOverflow = () => {
    const doc = document.documentElement;
    return doc.scrollWidth <= doc.clientWidth + 1 && doc.clientWidth >= innerWidth - 4;
  };
  const activityPillsWithinRow = () => {
    const rows = [...document.querySelectorAll(".activity-row")];
    if (!rows.length) return false;
    return rows.every((row) => {
      const rowRect = row.getBoundingClientRect();
      const pills = [...row.querySelectorAll(".pill")];
      return (
        pills.length >= 2 &&
        pills.every((pill) => {
          const rect = pill.getBoundingClientRect();
          return rect.left >= rowRect.left - 1 && rect.right <= rowRect.right + 1;
        })
      );
    });
  };
  const sidebarFooterControlsUnified = () => {
    const controls = [...document.querySelectorAll(".sidebar-footer > .sidebar-control")];
    if (controls.length !== 3) return false;
    const rects = controls.map((el) => el.getBoundingClientRect());
    const styles = controls.map((el) => getComputedStyle(el));
    const [firstRect] = rects;
    const [firstStyle] = styles;
    return (
      rects.every(
        (r) =>
          Math.abs(r.height - firstRect.height) <= 1 &&
          Math.abs(r.width - firstRect.width) <= 1 &&
          Math.abs(r.left - firstRect.left) <= 1,
      ) &&
      styles.every(
        (s) =>
          s.borderTopWidth === firstStyle.borderTopWidth &&
          s.borderTopColor === firstStyle.borderTopColor &&
          s.borderRadius === firstStyle.borderRadius &&
          s.backgroundColor === firstStyle.backgroundColor,
      )
    );
  };
  for (const [width, height] of [[1066, 703], [860, 580]]) {
    window.setContentSize(width, height);
    await waitFor((w, h) => Math.abs(innerWidth - w) <= 4 && Math.abs(innerHeight - h) <= 4, width, height);
    await visible("Connection & Live Control");
    assert.equal(
      await run(englishNoHorizontalOverflow),
      true,
      `English connection hub should not overflow horizontally (${width}x${height})`,
    );
    assert.equal(
      await run(sidebarFooterControlsUnified),
      true,
      `Sidebar footer controls should share unified box metrics and styling (${width}x${height})`,
    );
  }
  window.setContentSize(1066, 703);
  await waitFor(() => innerWidth >= 1000 && innerHeight >= 650);
  await visible("Connection & Live Control");
  await englishNoCjk("connection hub");
  await click("Projects");
  await visible("Add project");
  await englishNoCjk("projects view");
  assert.equal(
    await run(englishNoHorizontalOverflow),
    true,
    "English projects view should not overflow horizontally",
  );
  await click("Security & Permissions");
  await visible("Built-in non-bypassable redlines");
  await englishNoCjk("security view");
  assert.equal(
    await run(englishNoHorizontalOverflow),
    true,
    "English security view should not overflow horizontally",
  );
  // Expand the runtime environment and management cards so their dynamic values are checked too.
  await clickBar("Local runtime environment");
  await visible("Encoding");
  await englishNoCjk("expanded runtime environment");
  await clickBar("Local management API");
  await visible("Bound to 127.0.0.1 only");
  await englishNoCjk("expanded local management API");

  // Complete the remaining 6 navigation pages in English mode (zero CJK + no horizontal overflow).
  await click("Activity");
  await visible("Recent tool calls & approvals");
  await englishNoCjk("activity view");
  assert.equal(await run(englishNoHorizontalOverflow), true, "English activity view should not overflow horizontally");

  await click("Prompt Modules");
  await englishNoCjk("prompts view");
  assert.equal(await run(englishNoHorizontalOverflow), true, "English prompts view should not overflow horizontally");

  await click("Context Preview");
  await englishNoCjk("context preview view");
  assert.equal(await run(englishNoHorizontalOverflow), true, "English context preview view should not overflow horizontally");

  await click("Skill Library");
  await visible("Scan Roots");
  await englishNoCjk("skills view");
  assert.equal(await run(englishNoHorizontalOverflow), true, "English skills view should not overflow horizontally");

  await click("MCP Bridge");
  await visible("Import Center");
  await click("Configure desktop control preset");
  await visible("Disabled tools");
  await visible("PowerShell");
  await englishNoCjk("mcp bridge view");
  assert.equal(await run(englishNoHorizontalOverflow), true, "English MCP bridge view should not overflow horizontally");

  await click("Import Center");
  await visible("Scan Local Apps");
  await englishNoCjk("bridge import center");
  assert.equal(await run(englishNoHorizontalOverflow), true, "English import center should not overflow horizontally");
  await click("Back to MCP Bridge");

  await click("Authorization");
  await visible("Local OAuth Connections");
  await visible("Timed desktop control grant");
  await englishNoCjk("authorization center view");
  assert.equal(await run(englishNoHorizontalOverflow), true, "English authorization center view should not overflow horizontally");

  await click("Learning & Guide");
  await visible("How It Works");
  await englishNoCjk("learning guide principles tab");
  assert.equal(await run(englishNoHorizontalOverflow), true, "English learning principles tab should not overflow horizontally");
  await click("Approval Lab");
  await visible("Allow editing README.md?");
  await englishNoCjk("learning guide approval lab tab");
  assert.equal(await run(englishNoHorizontalOverflow), true, "English approval lab tab should not overflow horizontally");
  await click("Live Status");
  await visible("Local Status & Public Probe");
  await englishNoCjk("learning guide live status tab");
  assert.equal(await run(englishNoHorizontalOverflow), true, "English live status tab should not overflow horizontally");
  await click("Call Replay");
  await englishNoCjk("learning guide call replay tab");
  assert.equal(await run(englishNoHorizontalOverflow), true, "English call replay tab should not overflow horizontally");
  await click("Network Setup");
  await visible("Copy Agent Setup Prompt");
  await englishNoCjk("learning guide network setup tab");
  assert.equal(await run(englishNoHorizontalOverflow), true, "English learning guide should not overflow horizontally");
  assert.deepEqual(consoleErrors, [], "English walkthrough should not log console errors");

  // Pre-warmed approval popup: English rendering must have no Chinese residue.
  const approvalWindow = new BrowserWindow({
    width: 660,
    height: 640,
    useContentSize: true,
    show: false,
    webPreferences: {
      preload: path.join(root, "dist/electron/preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  await approvalWindow.loadFile(path.join(root, "dist-renderer/approval.html"));
  approvalWindow.webContents.on("console-message", (_event, level, message) => {
    if (level >= 3) consoleErrors.push(`approval: ${message}`);
  });
  const approvalRun = (fn, ...args) =>
    approvalWindow.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`);
  approvalWindow.webContents.send("approval:prompt", {
    requestId: "desktop-preview-1",
    operationType: "read",
    title: "Example: desktop approval popup preview",
    actionLabel: "Preview the approval popup (no side effects)",
    targetPath: path.join(folder, "ExampleWorkspace"),
    detail: "This is a safe walkthrough.",
    timeoutSeconds: 60,
    allowForever: true,
    allowWrite30m: false,
    isTestPreview: true,
  });
  for (let n = 0; n < 100; n++) {
    if (await approvalRun(() => !!document.querySelector(".approval-action-bar"))) break;
    await delay(50);
  }
  const approvalText = await approvalRun(() => document.body.innerText);
  assert.ok(approvalText.includes("Allow once"), "English approval popup should show English options");
  assert.ok(
    !/[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/.test(approvalText),
    "English approval popup should not contain untranslated Chinese",
  );
  for (const [operationType, expected] of [
    ["desktop_control", "Temporarily allow control (10 min)"],
    ["desktop_observe", "Allow observation for this session"],
  ]) {
    approvalWindow.webContents.send("approval:prompt", {
      requestId: operationType, operationType, title: "Desktop", actionLabel: "Fixture",
      targetPath: "Windows-MCP", detail: "Fixture", timeoutSeconds: 60,
      allowForever: false, allowWrite30m: false, desktopControlGrantMinutes: 10,
    });
    for (let n = 0; n < 60; n++) {
      if ((await approvalRun(() => document.body.innerText)).includes(expected)) break;
      await delay(40);
    }
    const rendered = await approvalRun(() => document.body.innerText);
    assert.ok(rendered.includes(expected), rendered);
    assert.doesNotMatch(rendered, /[\u3400-\u9fff]/);
    assert.ok(await approvalRun(() => document.body.scrollWidth <= window.innerWidth));
  }
  approvalWindow.destroy();

  const { capsuleHtml } = await load("../electron/desktop-capsule");
  const { desktopCapsuleText } = await load("../electron/desktop-capsule-policy");
  const capsule = new BrowserWindow({
    show: false, frame: false, focusable: false, width: 388, height: 76,
    webPreferences: { sandbox: true, preload: path.join(root, "dist/electron/desktop-capsule-preload.cjs") },
  });
  await capsule.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(capsuleHtml));
  for (const lang of ["zh-CN", "en-US"]) {
    capsule.webContents.send("capsule:update", {
      ...desktopCapsuleText(lang, null), expiresAt: Date.now() + 600000,
    });
    await delay(120);
    const state = await capsule.webContents.executeJavaScript(
      "({text:document.body.innerText, fits:document.body.scrollWidth<=innerWidth && document.body.scrollHeight<=innerHeight})"
    );
    assert.ok(state.fits, state.text);
    assert.match(state.text, lang === "en-US" ? /Hotkey unavailable/ : /热键不可用/);
    assert.match(state.text, /\d+:\d{2}/);
    assert.equal(capsule.isFocused(), false);
  }
  const clickStop = new Promise(resolve => capsule.webContents.ipc.once("capsule:stop", resolve));
  await capsule.webContents.executeJavaScript("document.querySelector('button').click()");
  await clickStop;
  capsule.destroy();

  await run(() => {
    const select = document.querySelector(".locale-select");
    select.value = "system";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await visible("工作台");
  await click("界面密度");
  await waitFor(() => document.querySelector(".hub-shell").dataset.density === "2");
  await click("界面密度");
  await click("界面密度");
  for (const [width, height] of [[860, 580], [1066, 703]]) {
    window.setContentSize(width, height);
    await waitFor((w, h) => Math.abs(innerWidth - w) <= 4 && Math.abs(innerHeight - h) <= 4, width, height);
    assert.equal(await run(() => {
      const sidebar = document.querySelector(".sidebar");
      const sidebarTop = document.querySelector(".sidebar-top");
      const brand = document.querySelector(".brand");
      const quota = document.querySelector(".quota-card");
      const nav = document.querySelector(".nav-list");
      if (!sidebar || !sidebarTop || !brand || !quota || !nav) return false;
      const brandBeforeQuota = brand.compareDocumentPosition(quota) & Node.DOCUMENT_POSITION_FOLLOWING;
      const quotaBeforeNav = quota.compareDocumentPosition(nav) & Node.DOCUMENT_POSITION_FOLLOWING;
      const beforeTop = quota.getBoundingClientRect().top;
      nav.scrollTop = nav.scrollHeight;
      const quotaRect = quota.getBoundingClientRect();
      const sidebarRect = sidebar.getBoundingClientRect();
      nav.scrollTop = 0;
      const noInnerScrollbar = [sidebarTop, quota, ...quota.querySelectorAll("*")]
        .every(el => el.scrollHeight <= el.clientHeight + 1);
      return Boolean(brandBeforeQuota && quotaBeforeNav)
        && noInnerScrollbar
        && getComputedStyle(sidebarTop).overflowY === "visible"
        && sidebar.scrollHeight <= sidebar.clientHeight + 1
        && quotaRect.top < nav.getBoundingClientRect().top
        && quotaRect.top === beforeTop
        && quotaRect.top < sidebarRect.top + 110
        && quotaRect.bottom <= innerHeight;
    }), true, `额度卡片应固定在左上角且自身无垂直滚动条（窗口 ${width}x${height}）`);
  }
  window.setContentSize(860, 580);
  await waitFor(() => Math.abs(innerWidth - 860) <= 4);
  await run(() => document.querySelector('button[title="粘贴 Cookie 接入额度"], button[title="更新 Cookie"]')?.click());
  await waitFor(() => !!document.querySelector(".quota-paste-card"));
  assert.equal(await run(() => {
    const sidebarTop = document.querySelector(".sidebar-top");
    const card = document.querySelector(".quota-paste-card");
    return sidebarTop.scrollHeight <= sidebarTop.clientHeight + 1
      && card.scrollHeight <= card.clientHeight + 1
      && getComputedStyle(sidebarTop).overflowY === "visible";
  }), true, "展开 Cookie 粘贴面板时额度区域也不得出现内部垂直滚动条");
  await run(() => document.querySelector('button[title="收起"]')?.click());
  await waitFor(() => !document.querySelector(".quota-paste-card"));
  window.setContentSize(1066, 703);
  await waitFor(() => innerWidth >= 1000 && innerHeight >= 650);
  await click("活动记录");
  await visible("最近调用与审批动态");
  await click("规范模块");
  await waitFor(() => !!document.querySelector(".module-name"));
  await run(() => document.querySelector(".module-name").click());
  await waitFor(() => !!document.querySelector(".module-drawer[open] .textarea"));
  await run(() => document.querySelector(".drawer-top button").click());
  await waitFor(() => !document.querySelector(".module-drawer"));
  await click("组合规则");
  await visible("排序值");
  await click("学习与指南");
  await click("授权实验");
  await visible("允许修改 README.md 吗");
  await click("拒绝");
  await visible("桌面已拒绝");
  assert.equal(fs.existsSync(path.join(project, "README.md")), false);
  await click("重新决定");
  await click("允许一次");
  await visible("模拟写入成功");
  assert.equal(fs.existsSync(path.join(project, "README.md")), false);

  await click("通信原理");
  await click("单步讲解");
  await visible("第 1 步");
  await click("时间线");
  await click("读取文件内容");
  await visible("第 5 步");
  assert.equal(await run(() => {
    const story = document.querySelector(".learn-story");
    const rail = story.querySelector(".learn-rail");
    return rail.clientWidth < story.clientWidth / 3 &&
      story.querySelector(".learn-art").clientWidth > 112 &&
      rail.querySelectorAll('[data-past="true"]').length === 4;
  }), true, "时间线应保留紧凑步骤栏、放大插图并标记已完成步骤");
  await click("全景图");
  await visible("本机只读取指定的 README.md");
  await run(() => {
    const select = document.querySelector(".learn-tools select");
    select.value = "write";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await click("时间线");
  await click("询问写入权限");
  await visible("允许修改 README.md 吗");
  assert.equal(await run(() => document.body.innerText.includes("模拟写入成功")), false);
  await click("拒绝");
  await visible("桌面已拒绝");
  for (const [scenario, ending] of [
    ["outside", "目录超出授权范围"],
    ["offline", "公网连接超时"],
    ["bridge", "结果沿原路返回"],
  ]) {
    await run(value => {
      const select = document.querySelector(".learn-tools select");
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }, scenario);
    await click(ending);
    await waitFor(text => document.querySelector(".learn-focus h2")?.textContent === text, ending);
  }
  await click("重播");
  await click("暂停");
  await click("全景图");
  await click("公网入口");
  await visible("为什么能从公网进来");
  await run(() => document.querySelector(".learn-dialog button").click());
  await click("调用回放");
  await visible("暂无历史记录");
  assert.equal(hub.getSnapshot(false).activities.length, 0);
  const denied = hub.projectStore.recordActivity({
    tool: "run_command", target: "pnpm test", operationType: "command", status: "denied",
    approvalSource: "project_policy", execution: "not_run", summary: "项目禁止执行命令",
  });
  web.send("hub:snapshot", hub.getSnapshot(false));
  await click("返回连接总控");
  await click("项目禁止执行命令");
  await click("查看本次调用回放");
  await waitFor(id => document.querySelector(".activity-replay-panel")?.dataset.activityId === id, denied.id);
  assert.equal(await run(() => document.querySelector(".learn-rail [aria-pressed=true]").dataset.status), "rejected");
  for (const [width, height] of [[846, 543], [1600, 900], [1066, 703]]) {
    window.setContentSize(width, height);
    await waitFor((w, h) => Math.abs(innerWidth - w) <= 4 && Math.abs(innerHeight - h) <= 4, width, height);
    assert.equal(await run(() => {
      const rail = document.querySelector(".learn-trace .learn-rail");
      const rows = [...rail.querySelectorAll("button")];
      return rows.length === 7 && rows.every(row => row.clientWidth <= 188 && row.scrollWidth <= row.clientWidth)
        && document.querySelector(".learn-trace img").clientWidth >= 100;
    }), true, `回放步骤栏应保持紧凑且状态完整（窗口宽度 ${width}）`);
  }
  await click("网页发起");
  await visible("网页");
  assert.equal(hub.getSnapshot(false).activities.length, 1);
  await click("当前状态");
  await visible("本机状态与公网探测");
  assert.equal(await run(() => {
    const nodes = [...document.querySelectorAll(".learn-live button")];
    return nodes.length === 8 && nodes.every(node => node.clientWidth <= 232);
  }), true, "当前状态应显示八个宽度受限的选项");
  await click("网络配置");
  await visible("复制 Agent 自动配置提示词");

  await click("MCP 桥接");
  await visible("配置桌面操控预设");
  await click("导入中心");
  await click("扫描本机应用");
  await visible("可导入 2");
  await visible("需处理 2");
  await visible("重复 1");
  await click("对比并改名");
  await click("确认并重新检查");
  await visible("已选 3 项");
  await click("补填密钥");
  await fill("dialog[open] input[type=password]", "demo-token");
  await click("确认并重新检查");
  await click("导入选中的 4");
  await visible("成功 3 项");
  await click("仅重试失败");
  await visible("成功 4 项");
  assert.deepEqual(
    commits.map((keys) => keys.length),
    [4, 1],
  );
  assert.equal(commits[0][1], commits[1][0]);
  assert.equal(manager.listConfigs().length, 6);
  assert.equal(manager.getServerConfig("search").headers.Authorization, "Bearer demo-token");
  assert.ok(!JSON.stringify(hub.getSnapshot(false)).includes("demo-token"));
  await click("完成");
  await click("导入中心");
  await fill("textarea", JSON.stringify({ mcpServers: { docs: { url: "https://docs.example.org/mcp" } } }));
  await click("检查配置");
  await visible("重复 1");
  await run((rootPath) => {
    const select = document.querySelector("select[aria-label=导入目标]");
    select.value = rootPath;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  }, project);
  await click("导入选中的 1");
  await visible("成功 1 项");
  const copies = manager.listConfigs().filter((c) => c.name === "docs");
  assert.equal(copies.length, 2);
  assert.equal(copies[0].scope, undefined);
  assert.deepEqual(copies[1].scope, { kind: "project", root: project });
  assert.equal(fs.readFileSync(source, "utf8"), text);
  const disk = JSON.parse(fs.readFileSync(path.join(folder, "mcp-bridges.json"), "utf8"));
  assert.equal(disk.servers.length, manager.listConfigs().length);
  assert.ok(disk.servers.every((s) => !s.enabled));
  await click("授权中心");
  await visible("本机 OAuth 连接");
  await visible("临时操控许可");
  await visible("本机状态不等同于 Google 账户状态");
  assert.equal(
    await run(
      () =>
        typeof window.geminiHub.revokeAuthToken === "function" &&
        typeof window.geminiHub.revokeAuthConnection === "function"
    ),
    true
  );
  // Populated English activity rows: localized system tool summaries & status pills stay within bounds.
  hub.projectStore.recordActivity({
    tool: "load_project_context",
    operationType: "context",
    target: "(global)",
    status: "allowed",
    approvalSource: "global_context",
    waitMs: 0,
    summary: "返回全局提示词、1 个已登记项目与 0 个已启用技能",
    execution: "succeeded",
    decision: { verdict: "allowed", effect: { kind: "exempt" } },
  });
  hub.projectStore.recordActivity({
    tool: "read_file",
    operationType: "read",
    target: path.join(project, "README.md"),
    projectName: "DemoProject",
    status: "allowed",
    approvalSource: "allow_once",
    waitMs: 1250,
    summary: "读取第 1-120/240 行",
    execution: "succeeded",
    decision: { verdict: "allowed", effect: { kind: "single" } },
  });
  hub.projectStore.recordActivity({
    tool: "write_file",
    operationType: "write",
    target: path.join(project, "notes.md"),
    projectName: "DemoProject",
    status: "denied",
    approvalSource: "deny",
    waitMs: 420,
    summary: "用户拒绝写入",
    execution: "not_run",
    decision: { verdict: "denied" },
  });
  web.send("hub:snapshot", hub.getSnapshot(false));
  await run(() => {
    const select = document.querySelector(".locale-select");
    select.value = "en-US";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await visible("Workbench");
  await click("Activity");
  await visible("Read lines 1-120 of 240");
  await visible("Returned global prompt, 1 registered project, and 0 enabled skills");
  await visible("User denied the write");
  for (const [width, height] of [[1066, 703], [860, 580]]) {
    window.setContentSize(width, height);
    await waitFor((w, h) => Math.abs(innerWidth - w) <= 4 && Math.abs(innerHeight - h) <= 4, width, height);
    assert.equal(
      await run(activityPillsWithinRow),
      true,
      `Populated English activity status pills should stay within each row (${width}x${height})`,
    );
    assert.equal(
      await run(englishNoHorizontalOverflow),
      true,
      `Populated English activity view should not overflow horizontally (${width}x${height})`,
    );
  }
  window.destroy();
  await manager.closeAll();
  fs.rmSync(path.join(folder, "mcp-bridges.json"), { force: true });
  console.log("Desktop import checks passed");
}

const watchdog = setTimeout(() => app.exit(2), 45_000);
app
  .whenReady()
  .then(check)
  .then(() => app.exit(0))
  .catch((error) => {
    console.error(error);
    app.exit(1);
  })
  .finally(() => clearTimeout(watchdog));
