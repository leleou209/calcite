/**
 * Wave 29 持久图与确定性应用三类节点（work_terminal / work_browser / flow_loop）前端共享元数据，
 * 独立拆文件以严守 AG-13d 单文件行数上限棘轮。
 */
export const W29_NODE_CLASS_ZH = {
  "nodeClass.work_terminal": "工作终端",
  "nodeClass.work_browser": "工作浏览器",
  "nodeClass.flow_loop": "循环 / 回环",
} as const;

export const W29_NODE_CLASS_EN = {
  "nodeClass.work_terminal": "Work Terminal",
  "nodeClass.work_browser": "Work Browser",
  "nodeClass.flow_loop": "Loop / Return",
} as const;

export const W29_NODE_CLASS_KEYS = {
  work_terminal: "nodeClass.work_terminal",
  work_browser: "nodeClass.work_browser",
  flow_loop: "nodeClass.flow_loop",
} as const;

export const W29_CLASS_ICON_NAMES = {
  work_terminal: "script",
  work_browser: "web",
  flow_loop: "branch",
} as const;

export const W29_CLASS_CAPABILITIES = {
  work_terminal: ["script_exec", "custom_ports"] as const,
  work_browser: ["custom_ports"] as const,
  flow_loop: ["custom_ports"] as const,
} as const;

export function buildW29AppearanceSpecs<TSpec>(
  makeSections: (ids: readonly string[]) => unknown,
): Record<"work_terminal" | "work_browser" | "flow_loop", TSpec> {
  return {
    work_terminal: {
      nodeClass: "work_terminal",
      defaultShape: "card",
      allowedShapes: ["card", "compact"],
      supportsAspectRatio: false,
      aspectRatioOptions: [],
      cardSections: makeSections(["status", "ports"]),
      defaultCardSections: ["status", "ports"],
      recommendedAccents: ["#0D9488", "#2563EB", "#10B981", "#F59E0B"],
      defaultWidth: 272,
      defaultHeight: 164,
      minWidth: 220,
      minHeight: 112,
      defaultBorderRadius: 14,
      summaryHint: "工作终端节点：顺序命令队列与常驻进程看护，输出五态信号。",
    } as TSpec,
    work_browser: {
      nodeClass: "work_browser",
      defaultShape: "card",
      allowedShapes: ["card", "compact"],
      supportsAspectRatio: false,
      aspectRatioOptions: [],
      cardSections: makeSections(["status", "ports"]),
      defaultCardSections: ["status", "ports"],
      recommendedAccents: ["#0284C7", "#0EA5E9", "#10B981", "#7C3AED"],
      defaultWidth: 276,
      defaultHeight: 172,
      minWidth: 220,
      minHeight: 116,
      defaultBorderRadius: 14,
      summaryHint: "工作浏览器节点：隐藏 / 内置标签 / 独立窗应用宿主与端口监听。",
    } as TSpec,
    flow_loop: {
      nodeClass: "flow_loop",
      defaultShape: "card",
      allowedShapes: ["card", "compact", "diamond"],
      supportsAspectRatio: false,
      aspectRatioOptions: [],
      cardSections: makeSections(["status", "ports"]),
      defaultCardSections: ["status", "ports"],
      recommendedAccents: ["#7C3AED", "#0EA5E9", "#F97316", "#10B981"],
      defaultWidth: 260,
      defaultHeight: 156,
      minWidth: 200,
      minHeight: 108,
      defaultBorderRadius: 14,
      summaryHint: "循环激发 / 回环节点（Go Back）：确定性代码循环与 return 状态跳转。",
    } as TSpec,
  };
}

export function buildW29ClassScaffolds<TScaffold>(): Record<
  "work_terminal" | "work_browser" | "flow_loop",
  TScaffold
> {
  return {
    work_terminal: {
      primitive: "script",
      icon: "terminal",
      defaultName: "工作终端",
      defaultDescription: "有序命令序列与常驻进程看护节点，持续发射五态信号。",
      buildDefaults: (label: string) => ({
        label,
        nodeClass: "work_terminal",
        toolMode: "none",
        tools: [],
        script: { runtime: "command", command: "", timeoutMs: 0 },
        workTerminal: {
          steps: [{ id: "step_1", label: "启动命令", command: "echo ready", longRunning: false }],
          attachToTerminalDock: true,
          stallTimeoutMs: 0,
        },
      }),
    } as TScaffold,
    work_browser: {
      primitive: "script",
      icon: "web",
      defaultName: "工作浏览器",
      defaultDescription: "节点独占网页运行宿主（隐藏 / 内置标签 / 独立应用窗）与端口监听。",
      buildDefaults: (label: string) => ({
        label,
        nodeClass: "work_browser",
        toolMode: "none",
        tools: [],
        script: { runtime: "system", command: "", timeoutMs: 0 },
        workBrowser: {
          displayMode: "dock_tab",
          sourceMode: "port_watch",
          lifecycleMode: "live_host",
          watchPort: 3000,
          watchPath: "/",
          autoReload: true,
          cookiePolicy: "session",
          enableAppBridge: false,
        },
      }),
    } as TScaffold,
    flow_loop: {
      primitive: "script",
      icon: "gate",
      defaultName: "循环激发器",
      defaultDescription: "确定性代码循环与 Go Back 回环控制节点。",
      buildDefaults: (label: string) => ({
        label,
        nodeClass: "flow_loop",
        toolMode: "none",
        tools: [],
        script: { runtime: "system", command: "", timeoutMs: 10_000 },
        flowLoop: {
          role: "driver",
          mode: "count",
          count: 3,
          maxIterations: 100,
          cooldownMs: 0,
          collectMode: "array_json",
        },
      }),
    } as TScaffold,
  };
}

