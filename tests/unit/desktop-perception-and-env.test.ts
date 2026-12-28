/**
 * 持续视觉感知与统一执行环境管理层（W1–W5）全量单测 + 集成测试 + 红队安全测试（RT-01 ~ RT-06）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  BrowserBridge,
  DesktopBridge,
  DesktopControlSettings,
  DesktopFrame,
  DesktopScreenshotExResult,
  DesktopWindowInfo,
} from "@calcite/contract";
import {
  BrowserContextProvider,
  ExecutionEnvironmentManager,
  HostDesktopProvider,
  buildDesktopTools,
  checkFrameFreshness,
  compareLumaGrids,
  LUMA_GRID_SIZE,
  mapFramePointToScreen,
  pruneVisualContextMessages,
  runStabilityDetectionLoop,
} from "@calcite/node-agent";

const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const TINY_PNG_B64_ALT =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function makeGrid(fill: number, mutateCells?: Array<{ r: number; c: number; val: number }>): number[] {
  const g = new Array<number>(LUMA_GRID_SIZE).fill(fill);
  for (const m of mutateCells ?? []) {
    g[m.r * 32 + m.c] = m.val;
  }
  return g;
}

function createMockDesktopBridge(opts?: {
  windows?: DesktopWindowInfo[];
  cursor?: { x: number; y: number };
  onClick?: (pt: { x: number; y: number }) => void;
  onInvoke?: (req: Record<string, unknown>) => { ok: boolean; patternUsed?: "invoke" | "value" | "selection" | "toggle" };
}): DesktopBridge & {
  setWindows: (w: DesktopWindowInfo[]) => void;
  setCursor: (c: { x: number; y: number }) => void;
  setNextShot: (shot: Partial<DesktopScreenshotExResult>) => void;
  clicks: Array<{ x: number; y: number }>;
  invokes: Array<Record<string, unknown>>;
} {
  let enabled = true;
  let emergencyStopped = false;
  let windows: DesktopWindowInfo[] = opts?.windows ?? [
    {
      handle: "0x1001",
      pid: 4242,
      processName: "notepad",
      title: "Visual Arena - Notepad",
      x: 400,
      y: 200,
      width: 800,
      height: 600,
      isForeground: true,
      isMinimized: false,
    },
  ];
  let cursor = opts?.cursor ?? { x: 500, y: 300 };
  let shotOverride: Partial<DesktopScreenshotExResult> = {};
  const clicks: Array<{ x: number; y: number }> = [];
  const invokes: Array<Record<string, unknown>> = [];

  const bridge: DesktopBridge & {
    setWindows: (w: DesktopWindowInfo[]) => void;
    setCursor: (c: { x: number; y: number }) => void;
    setNextShot: (shot: Partial<DesktopScreenshotExResult>) => void;
    clicks: Array<{ x: number; y: number }>;
    invokes: Array<Record<string, unknown>>;
  } = {
    clicks,
    invokes,
    setWindows(w) {
      windows = w;
    },
    setCursor(c) {
      cursor = c;
    },
    setNextShot(s) {
      shotOverride = s;
    },
    getStatus() {
      return {
        platform: "win32",
        supported: true,
        enabled,
        emergencyStopped,
        killSwitchHint: "Ctrl+Shift+Alt+X",
      };
    },
    emergencyStop() {
      emergencyStopped = true;
    },
    resetEmergencyStop() {
      emergencyStopped = false;
    },
    async listWindows() {
      return windows.map((w) => ({ ...w }));
    },
    async getUiTree() {
      const win = windows[0] ?? null;
      return {
        window: win,
        elements: win
          ? [
              {
                ref: 1,
                name: "Submit Order",
                controlType: "Button",
                automationId: "btn_submit",
                x: win.x + 120,
                y: win.y + 80,
                width: 100,
                height: 36,
                enabled: true,
                patterns: ["invoke"],
              },
              {
                ref: 2,
                name: "Canvas Widget",
                controlType: "Custom",
                x: win.x + 300,
                y: win.y + 200,
                width: 80,
                height: 40,
                enabled: true,
                patterns: [],
              },
            ]
          : [],
      };
    },
    async screenshot() {
      return { base64: TINY_PNG_B64, width: 800, height: 600, activeWindow: windows[0]?.title };
    },
    async screenshotEx(sOpts) {
      const target = sOpts?.windowTitle
        ? windows.find(
            (w) =>
              w.handle.toLowerCase() === sOpts.windowTitle!.toLowerCase() ||
              w.title.toLowerCase().includes(sOpts.windowTitle!.toLowerCase()),
          )
        : windows[0];
      if (sOpts?.windowTitle && !target && sOpts.strictWindow !== false) {
        return {
          ok: false,
          error: `window_not_found:${sOpts.windowTitle}`,
          base64: "",
          width: 0,
          height: 0,
          bounds: { x: 0, y: 0, width: 0, height: 0 },
          displayScale: 1,
          captureSource: "window-print",
        };
      }
      const win = target ?? windows[0];
      return {
        ok: true,
        base64: TINY_PNG_B64,
        width: win?.width ?? 800,
        height: win?.height ?? 600,
        mimeType: "image/png",
        bounds: win ? { x: win.x, y: win.y, width: win.width, height: win.height } : { x: 0, y: 0, width: 800, height: 600 },
        displayScale: 1.5,
        captureSource: "window-print",
        ...(win
          ? {
              window: {
                handle: win.handle,
                title: win.title,
                processName: win.processName,
                processId: win.pid,
                isForeground: win.isForeground,
                isMinimized: win.isMinimized,
              },
            }
          : {}),
        lumaGrid: makeGrid(120),
        ...shotOverride,
      };
    },
    async captureRegion(rOpts) {
      const zoom = rOpts.zoom ?? 2;
      const win = windows[0]!;
      return {
        ok: true,
        base64: TINY_PNG_B64_ALT,
        width: Math.round(rOpts.width * zoom),
        height: Math.round(rOpts.height * zoom),
        mimeType: "image/png",
        bounds: { x: win.x + rOpts.x, y: win.y + rOpts.y, width: rOpts.width, height: rOpts.height },
        displayScale: 1.5,
        captureSource: "region-crop",
        window: {
          handle: win.handle,
          title: win.title,
          processName: win.processName,
          processId: win.pid,
          isForeground: win.isForeground,
          isMinimized: win.isMinimized,
        },
        lumaGrid: makeGrid(140),
      };
    },
    async focusWindow(query) {
      const w = windows.find((x) => x.title.toLowerCase().includes(query.toLowerCase()));
      return w ? { ok: true, window: w } : { ok: false, error: "not_found" };
    },
    async click(cOpts) {
      clicks.push({ x: cOpts.x, y: cOpts.y });
      cursor = { x: cOpts.x, y: cOpts.y };
      opts?.onClick?.({ x: cOpts.x, y: cOpts.y });
      return { ok: true };
    },
    async drag() {
      return { ok: true };
    },
    async typeText() {
      return { ok: true };
    },
    async hotkey() {
      return { ok: true };
    },
    async scroll() {
      return { ok: true };
    },
    async launchApp() {
      return { ok: true, pid: 9999 };
    },
    async clipboardRead() {
      return "hello";
    },
    async clipboardWrite() {
      return { ok: true };
    },
    async invokeElement(req) {
      invokes.push(req as unknown as Record<string, unknown>);
      if (opts?.onInvoke) return opts.onInvoke(req as unknown as Record<string, unknown>);
      return { ok: true, patternUsed: "invoke" };
    },
    async getCursorPosition() {
      return { ...cursor };
    },
  };
  return bridge;
}

test("CoordinateMapper handles window offset, negative multi-monitor coords, and 2x region zoom", () => {
  const negMonitorFrame: DesktopFrame = {
    frameId: "frame_0001",
    envId: "host-default",
    sessionId: "s1",
    capturedAt: Date.now(),
    captureSource: "window-print",
    bounds: { x: -1280, y: 120, width: 800, height: 600 },
    displayScale: 1.5,
    image: { width: 800, height: 600, mimeType: "image/png" },
    contentHash: "aaa",
    stability: "stable",
    changedRegions: [],
    changeRatio: 0,
  };
  const pt = mapFramePointToScreen(negMonitorFrame, 150, 80);
  assert.deepEqual(pt, { x: -1130, y: 200, source: "frame-relative" });

  // 2x 局部放大帧：裁剪区在屏幕 (500, 300, 200x100)，放大成 400x200 像素
  const zoomFrame: DesktopFrame = {
    ...negMonitorFrame,
    frameId: "frame_0002",
    captureSource: "region-crop",
    bounds: { x: 500, y: 300, width: 200, height: 100 },
    image: { width: 400, height: 200, mimeType: "image/png" },
    regionOf: { parentFrameId: "frame_0001", cropRect: { x: 100, y: 100, width: 200, height: 100 }, zoom: 2 },
  };
  const zPt = mapFramePointToScreen(zoomFrame, 100, 50);
  assert.deepEqual(zPt, { x: 550, y: 325, source: "region-zoom" });

  // 过期帧检测：窗口漂移 > 8px 必须拒绝
  const stale = checkFrameFreshness({
    frame: {
      ...negMonitorFrame,
      window: { handle: "0x1", title: "A", processName: "a", processId: 1, isForeground: true, isMinimized: false },
    },
    currentWindow: {
      handle: "0x1",
      pid: 1,
      processName: "a",
      title: "A",
      x: -1200,
      y: 120,
      width: 800,
      height: 600,
      isForeground: true,
      isMinimized: false,
    },
  });
  assert.equal(stale.fresh, false);
  assert.equal(stale.reason, "window_bounds_shifted");
});

test("FrameComparator clusters 32x18 diff blocks and masks clock/cursor noise", () => {
  const gA = makeGrid(100);
  const gB = makeGrid(100, [
    { r: 5, c: 10, val: 210 },
    { r: 5, c: 11, val: 210 },
    { r: 6, c: 10, val: 210 },
    // 右下角时钟块噪声
    { r: 17, c: 31, val: 250 },
  ]);
  const diff = compareLumaGrids(gA, gB, { width: 1280, height: 720 }, { ignoreClockCorner: true });
  assert.equal(diff.changed, true);
  assert.equal(diff.changedBlocks, 3);
  assert.equal(diff.changedRegions.length, 1);
  assert.ok(diff.changedRegions[0]!.x >= 380 && diff.changedRegions[0]!.y >= 180);
});

test("StabilityDetector waits for delayed visual change and settles cleanly", async () => {
  let step = 0;
  const grids = [makeGrid(100), makeGrid(100), makeGrid(180), makeGrid(180), makeGrid(180)];
  const res = await runStabilityDetectionLoop({
    capture: async () => {
      const idx = Math.min(step++, grids.length - 1);
      return {
        ok: true,
        base64: idx >= 2 ? TINY_PNG_B64_ALT : TINY_PNG_B64,
        width: 800,
        height: 600,
        bounds: { x: 0, y: 0, width: 800, height: 600 },
        displayScale: 1,
        captureSource: "window-print",
        lumaGrid: grids[idx]!,
      };
    },
    baseline: { lumaGrid: makeGrid(100) },
    options: {
      initialDelayMs: 0,
      pollIntervalMs: 20,
      stableFramesRequired: 2,
      minStableDurationMs: 20,
      timeoutMs: 1500,
      requireChangeFirst: true,
    },
  });
  assert.equal(res.stability, "stable");
  assert.equal(res.timedOut, false);
  assert.ok((res.changeRatio ?? 0) > 0.5);
});

test("RT-05: pruneVisualContextMessages caps active toolResult images to 3 over 50 steps without breaking protocol", () => {
  const msgs: Array<{ role: string; toolCallId?: string; content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> }> = [
    { role: "user", content: [{ type: "text", text: "Check UI" }, { type: "image", data: TINY_PNG_B64, mimeType: "image/png" }] },
  ];
  for (let i = 1; i <= 50; i++) {
    msgs.push({
      role: "assistant",
      content: [{ type: "toolCall", text: `call_${i}` }],
    });
    msgs.push({
      role: "toolResult",
      toolCallId: `call_${i}`,
      content: [
        { type: "text", text: JSON.stringify({ frame: { frameId: `frame_${String(i).padStart(4, "0")}` } }) },
        { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
      ],
    });
  }
  const pruned = pruneVisualContextMessages(msgs, 3);
  assert.equal(pruned.keptImageCount, 3);
  assert.equal(pruned.prunedImageCount, 47);
  assert.equal(pruned.messages.length, msgs.length);

  // 用户主动上传的图片绝不被裁剪
  assert.equal(pruned.messages[0]!.content[1]!.type, "image");
  // 最早的 toolResult 图片被替换为包含 desktop_recall_frame 的文本提示
  const firstTool = pruned.messages[2]!;
  assert.equal(firstTool.content[1]!.type, "text");
  assert.match(firstTool.content[1]!.text ?? "", /desktop_recall_frame/);
  assert.match(firstTool.content[1]!.text ?? "", /frame_0001/);
  // 最后 3 个 toolResult 仍保留真实 ImageContent
  const lastTool = pruned.messages[pruned.messages.length - 1]!;
  assert.equal(lastTool.content[1]!.type, "image");
});

test("Multimodal desktop tools: observe, inspect_region, click_element (UIA + fallback), RT-01, RT-02, RT-03", async () => {
  const wsDir = mkdtempSync(join(tmpdir(), "calcite-desktop-vis-"));
  try {
    const bridge = createMockDesktopBridge();
    const settings: DesktopControlSettings = {
      enabled: true,
      defaultWindowScope: "Visual Arena",
      defaultMaxSteps: 20,
      captureEveryStep: true,
      pauseOnUserMouseMove: true,
    };

    const tools = buildDesktopTools({
      bridge,
      settings,
      workspaceDir: wsDir,
      allowedToolIds: [
        "desktop_observe",
        "desktop_screenshot",
        "desktop_inspect_region",
        "desktop_click",
        "desktop_click_element",
        "desktop_recall_frame",
        "desktop_compare",
      ],
    });
    const byName = new Map(tools.map((t) => [t.name, t]));

    // 1. desktop_observe 返回真实 ImageContent + frameId + elements
    const obsRes = (await byName.get("desktop_observe")!.execute("c1", {} as never, undefined as never, undefined as never, undefined as never)) as any;
    assert.equal(obsRes.content.length, 2);
    assert.equal(obsRes.content[1].type, "image");
    assert.equal(obsRes.content[1].mimeType, "image/png");
    const obsMeta = JSON.parse(obsRes.content[0].text);
    assert.equal(obsMeta.ok, true);
    assert.equal(obsMeta.frame.frameId, "frame_0001");
    assert.equal(obsMeta.frame.elements.length, 2);

    // 2. RT-01: 请求不存在或作用域外窗口必须拒绝，绝不回退全屏
    const leakRes = (await byName.get("desktop_screenshot")!.execute("c2", { windowTitle: "Secret Banking App" } as never, undefined as never, undefined as never, undefined as never)) as any;
    const leakJson = JSON.parse(leakRes.content[0].text);
    assert.equal(leakJson.ok, false);
    assert.equal(leakRes.content.some((b: { type: string }) => b.type === "image"), false);

    // 3. desktop_click_element 优先走 UIA InvokePattern（不移动宿主鼠标）
    const invRes = (await byName.get("desktop_click_element")!.execute("c3", { frameId: "frame_0001", elementId: "e1" } as never, undefined as never, undefined as never, undefined as never)) as any;
    const invJson = JSON.parse(invRes.content[0].text);
    assert.equal(invJson.ok, true);
    assert.equal(invJson.feedback.usedUiaPattern, "invoke");
    assert.equal(bridge.invokes.length, 1);
    assert.equal(bridge.clicks.length, 0);

    // 4. desktop_inspect_region 2x 放大，随后基于放大帧点击自动精确换算到屏幕绝对坐标
    const regRes = (await byName.get("desktop_inspect_region")!.execute("c4", { frameId: "frame_0001", x: 100, y: 100, width: 200, height: 100, zoom: 2 } as never, undefined as never, undefined as never, undefined as never)) as any;
    const regJson = JSON.parse(regRes.content[0].text);
    assert.equal(regRes.content[1].type, "image");
    const zoomFrameId = regJson.frame.frameId;

    const clickZoomRes = (await byName.get("desktop_click")!.execute("c5", { frameId: zoomFrameId, x: 100, y: 50 } as never, undefined as never, undefined as never, undefined as never)) as any;
    const clickZoomJson = JSON.parse(clickZoomRes.content[0].text);
    assert.equal(clickZoomJson.ok, true);
    // 窗口 (400,200) + crop (100,100) + zoom(100,50)/2 = (550, 325)
    assert.deepEqual(bridge.clicks[0], { x: 550, y: 325 });

    // 5. RT-03: 人类突然把鼠标移走 > 40px，下一步动作立刻暂停让权
    bridge.setCursor({ x: 950, y: 600 });
    const mouseRes = (await byName.get("desktop_click")!.execute("c6", { frameId: zoomFrameId, x: 20, y: 20 } as never, undefined as never, undefined as never, undefined as never)) as any;
    const mouseJson = JSON.parse(mouseRes.content[0].text);
    assert.equal(mouseJson.ok, false);
    assert.equal(mouseJson.feedback.pausedByUserMouse, true);

    // 6. RT-02: 窗口移位后使用旧 frameId 点击必须被 staleFrameRejected 拦截并返回新图
    bridge.setWindows([
      {
        handle: "0x1001",
        pid: 4242,
        processName: "notepad",
        title: "Visual Arena - Notepad",
        x: 700,
        y: 250,
        width: 800,
        height: 600,
        isForeground: true,
        isMinimized: false,
      },
    ]);
    const staleRes = (await byName.get("desktop_click")!.execute("c7", { frameId: "frame_0001", x: 10, y: 10 } as never, undefined as never, undefined as never, undefined as never)) as any;
    const staleJson = JSON.parse(staleRes.content[0].text);
    assert.equal(staleJson.ok, false);
    assert.equal(staleJson.feedback.staleFrameRejected, true);
    assert.equal(staleRes.content[1].type, "image");

    // 7. desktop_recall_frame 回看历史帧
    const recRes = (await byName.get("desktop_recall_frame")!.execute("c8", { frameId: "frame_0001" } as never, undefined as never, undefined as never, undefined as never)) as any;
    assert.equal(recRes.content[1].type, "image");
  } finally {
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test("ExecutionEnvironmentManager: per-inputLockKey serial vs parallel leases, observer RBAC, RT-04 & RT-06", async () => {
  const manager = new ExecutionEnvironmentManager({
    getMaxConcurrentInstances: () => 2,
  });

  const hostBridge = createMockDesktopBridge();
  manager.registerProvider(
    new HostDesktopProvider({
      bridge: hostBridge,
      getSettings: () => ({ enabled: true, defaultMaxSteps: 30, captureEveryStep: true }),
    }),
  );

  // 独立 BrowserContext 工厂：每个实例延迟 40ms 模拟并发网页操作
  const timeline: string[] = [];
  const makeMockBrowser = (label: string): BrowserBridge => ({
    async getState() {
      return { attached: true, url: `http://local/${label}`, title: label, loading: false, canGoBack: false, canGoForward: false };
    },
    async navigate(url) {
      timeline.push(`start:${label}`);
      await new Promise((r) => setTimeout(r, 40));
      timeline.push(`end:${label}`);
      return { ok: true, action: "navigate", url };
    },
    async snapshot() {
      return { url: `http://local/${label}`, title: label, markdown: label, elements: [], links: [], capturedAt: Date.now() };
    },
    async screenshot() {
      return { base64: TINY_PNG_B64, url: `http://local/${label}`, title: label, width: 1024, height: 640 };
    },
    async click() {
      return { ok: true, action: "click" };
    },
    async type() {
      return { ok: true, action: "type" };
    },
    async select() {
      return { ok: true, action: "select" };
    },
    async scroll() {
      return { ok: true, action: "scroll" };
    },
    async wait() {
      return { ok: true, action: "wait" };
    },
    async evaluate() {
      return { ok: true, action: "evaluate" };
    },
  });

  manager.registerProvider(
    new BrowserContextProvider({
      createBridge: async (req) => makeMockBrowser(req.name ?? req.envId),
    }),
  );

  // 创建 2 个独立浏览器环境（达到并发预算上限 2）
  const b1 = await manager.create({
    kind: "browser",
    name: "b1",
    ownerAgentId: "agent-1",
    authorizedObservers: ["supervisor-1"],
  });
  const b2 = await manager.create({
    kind: "browser",
    name: "b2",
    ownerAgentId: "agent-2",
    authorizedObservers: ["supervisor-1"],
  });

  // RT-06: 超出 maxConcurrentInstances(2) 必须拒绝
  await assert.rejects(() => manager.create({ kind: "browser", name: "b3" }), /concurrency budget exceeded/i);

  // 两个独立浏览器环境拥有不同 inputLockKey，必须真并行执行（start:b1 与 start:b2 均先于 end）
  await Promise.all([
    manager.executeWithLease(b1.descriptor.id, "agent-1", { type: "navigate", url: "http://a.test" }),
    manager.executeWithLease(b2.descriptor.id, "agent-2", { type: "navigate", url: "http://b.test" }),
  ]);
  assert.equal(timeline.slice(0, 2).every((ev) => ev.startsWith("start:")), true);

  // 单写多读权限：授权监督者 supervisor-1 可只读观测；未授权 agent-evil 被拒绝
  const supObs = await manager.observeAs(b1.descriptor.id, "supervisor-1");
  assert.equal(supObs.frame.envId, b1.descriptor.id);
  await assert.rejects(() => manager.observeAs(b1.descriptor.id, "agent-evil"), /not authorized/i);

  // RT-04: 全局急停立刻熔断全部环境并拒绝写租约
  await manager.emergencyStopAll("redteam-estop");
  assert.equal(manager.isEmergencyStopped(), true);
  assert.equal(b1.descriptor.status, "paused");
  await assert.rejects(() => manager.acquireWriteLease(b1.descriptor.id, "agent-1"), /emergency stop/i);
  await manager.resetEmergencyStop();
  assert.equal(b1.descriptor.status, "ready");
});

test("Daemon env.* RPC end-to-end: list, observe, pause, resume, takeover, release_takeover", async () => {
  const { createRpcRouterV2 } = await import("@calcite/rpc");
  const { createDaemonEnvironmentManager } = await import("../../apps/daemon/src/execution-environment-manager.ts");

  const bridge = createMockDesktopBridge();
  const wsDir = mkdtempSync(join(tmpdir(), "calcite-env-rpc-"));
  try {
    const handle = createDaemonEnvironmentManager({
      desktopDriver: bridge,
      getDesktopSettings: () => ({
        enabled: true,
        defaultMaxSteps: 30,
        captureEveryStep: true,
        multiInstance: { enabled: true, maxConcurrentInstances: 3, isolationMode: "isolated_windows", autoCleanupTestWindows: true },
      }),
      getWorkspaceDir: () => wsDir,
    });
    const router = createRpcRouterV2({
      workspaceDir: wsDir,
      env: handle.port,
    });

    const listRes = (await router.dispatch({ method: "env.list" })) as any;
    assert.ok(listRes.result.environments.some((e: any) => e.descriptor.id === "host-default"));
    assert.equal(listRes.result.maxConcurrentInstances, 3);

    const obsRes = (await router.dispatch({ method: "env.observe", params: { envId: "host-default" } })) as any;
    assert.equal(obsRes.result.ok, true);
    assert.match(obsRes.result.imageDataUrl, /^data:image\/png;base64,/);

    const toRes = (await router.dispatch({ method: "env.takeover", params: { envId: "host-default", reason: "manual check" } })) as any;
    assert.equal(toRes.result.ok, true);
    assert.equal(toRes.result.summary.descriptor.status, "takeover");

    const relRes = (await router.dispatch({ method: "env.release_takeover", params: { envId: "host-default" } })) as any;
    assert.equal(relRes.result.ok, true);
    assert.equal(relRes.result.summary.descriptor.status, "ready");

    const pauseRes = (await router.dispatch({ method: "env.pause", params: { envId: "host-default" } })) as any;
    assert.equal(pauseRes.result.summary.descriptor.status, "paused");

    const resumeRes = (await router.dispatch({ method: "env.resume", params: { envId: "host-default" } })) as any;
    assert.equal(resumeRes.result.summary.descriptor.status, "ready");
  } finally {
    rmSync(wsDir, { recursive: true, force: true });
  }
});
