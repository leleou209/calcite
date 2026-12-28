/**
 * @calcite/prefab —— Wave 29 持久图与确定性应用三组内置预制件（4 个）。
 *
 * 严格遵守双通道元数据规范：
 * - `annotation`：人类可读中文说明（0 Token，绝不注入模型）；
 * - `aiPrompt`：精简英文接线契约（供 AI 助手调用）。
 */
import type { NodePrefabDef } from "@calcite/contract";
import { prefab } from "./helpers.ts";

export const PERSISTENT_APP_PREFABS: readonly NodePrefabDef[] = [
  prefab(
    "builtin:work-terminal",
    "工作终端",
    "按序执行命令队列并可看护常驻进程，持续输出运行 / 维持 / 停滞 / 报错等五态信号",
    "control",
    "terminal",
    "script",
    {
      label: "工作终端",
      nodeClass: "work_terminal",
      toolMode: "none",
      tools: [],
      outputContract: { mode: "text" },
      ports: {
        inputs: [{ id: "in", label: "启动参数", dataType: "any", role: "optional", optional: true, multiple: true }],
        outputs: [
          { id: "sustained", label: "就绪/维持", dataType: "json", role: "normal" },
          { id: "stalled", label: "停滞信号", dataType: "text", role: "route", routeKey: "stalled" },
          { id: "exited", label: "正常退出", dataType: "json", role: "route", routeKey: "exited" },
          { id: "error", label: "报错信号", dataType: "text", role: "error" },
          { id: "output", label: "终端输出", dataType: "text", role: "normal" },
        ],
      },
      script: { runtime: "command", command: "", timeoutMs: 0 },
      workTerminal: {
        steps: [{ id: "step_1", label: "启动命令", command: "echo ready", longRunning: false }],
        attachToTerminalDock: true,
        stallTimeoutMs: 0,
      },
      exposedControls: [
        {
          key: "cwd",
          label: "工作目录",
          type: "text",
          defaultValue: "",
          bindPath: "workTerminal.cwd",
          showOnCard: false,
        },
        {
          key: "stallTimeoutMs",
          label: "停滞阈值",
          type: "number",
          defaultValue: 0,
          min: 0,
          max: 300000,
          step: 1000,
          unit: "ms",
          bindPath: "workTerminal.stallTimeoutMs",
          showOnCard: true,
        },
      ],
    },
    {
      nameEn: "Work Terminal",
      descriptionEn: "Sequential command runner and supervised long-running process node emitting starting/sustained/stalled/exited/error signals.",
      usageHintEn: "Configure overrides.workTerminal.steps (only last step may set longRunning=true) and optional readiness probe.",
    },
    {
      annotation: {
        summary: "有序命令编排与常驻进程看护终端（0 Token 激发本地构建与后台服务）",
        notes: "前 N-1 步按序同步执行，最后一步可标记为常驻进程（longRunning）并配置就绪探针，就绪后自动维持运行并向工作浏览器或下游发射信号。",
        tags: ["工作终端", "常驻进程", "持久图", "信号"],
      },
      aiPrompt:
        "Use builtin:work-terminal for ordered shell steps or supervised background servers (zero LLM). Configure overrides.workTerminal={steps,readiness,stallTimeoutMs}. Wire 'sustained' to work-browser.",
      presentation: { w: 288, h: 208, accentColor: "#0D9488" },
    },
  ),
  prefab(
    "builtin:work-browser",
    "工作浏览器",
    "为节点开辟独占内置浏览器标签页、隐藏页面或独立窗口，运载本地网页文件或监听本机端口",
    "control",
    "globe",
    "script",
    {
      label: "工作浏览器",
      nodeClass: "work_browser",
      toolMode: "none",
      tools: [],
      outputContract: { mode: "text" },
      ports: {
        inputs: [
          { id: "files", label: "网页文件", dataType: "file", role: "optional", optional: true, multiple: true },
          { id: "url", label: "地址/端口", dataType: "any", role: "optional", optional: true },
          { id: "reload", label: "刷新触发", dataType: "any", role: "optional", optional: true },
        ],
        outputs: [
          { id: "ready", label: "就绪状态", dataType: "json", role: "normal" },
          { id: "events", label: "页面事件", dataType: "json", role: "normal" },
          { id: "console_errors", label: "控制台报错", dataType: "text", role: "error" },
          { id: "snapshot", label: "页面快照", dataType: "text", role: "normal" },
        ],
      },
      script: { runtime: "system", command: "", timeoutMs: 0 },
      workBrowser: {
        displayMode: "dock_tab",
        sourceMode: "port_watch",
        watchPort: 3000,
        watchPath: "/",
        autoReload: true,
        cookiePolicy: "session",
        enableAppBridge: false,
      },
      exposedControls: [
        {
          key: "displayMode",
          label: "显示形态",
          type: "select",
          defaultValue: "dock_tab",
          bindPath: "workBrowser.displayMode",
          options: [
            { value: "headless", label: "后台隐藏" },
            { value: "dock_tab", label: "内置标签页" },
            { value: "standalone_window", label: "独立浏览器窗口" },
          ],
          showOnCard: true,
        },
        {
          key: "lifecycleMode",
          label: "生命形态",
          type: "select",
          defaultValue: "",
          bindPath: "workBrowser.lifecycleMode",
          options: [
            { value: "", label: "自动（隐藏=单次 / 窗口=常驻）" },
            { value: "oneshot_inspect", label: "单次检查（跑完释放）" },
            { value: "live_host", label: "常驻宿主（持续挂起）" },
          ],
          showOnCard: true,
        },
        {
          key: "watchPort",
          label: "监听端口",
          type: "number",
          defaultValue: 3000,
          min: 1,
          max: 65535,
          step: 1,
          bindPath: "workBrowser.watchPort",
          showOnCard: true,
        },
      ],
    },
    {
      nameEn: "Work Browser",
      descriptionEn: "Deterministic embedded browser host (headless, dock tab, or standalone window) serving sandboxed local web files or watching localhost ports.",
      usageHintEn: "Configure overrides.workBrowser={displayMode:'headless'|'dock_tab'|'standalone_window',sourceMode:'file_bundle'|'port_watch'|'url',lifecycleMode?:'oneshot_inspect'|'live_host',entryPath|watchPort|url}. Omitting lifecycleMode defaults headless->oneshot_inspect (completes & releases) and visible modes->live_host (sustained).",
    },
    {
      annotation: {
        summary: "节点独占的确定性网页运行载体（隐藏 / 内置标签 / 独立应用窗）",
        notes: "载入本地网页文件（file_bundle）时由底座自动启动受沙箱保护的只读本地静态服务（严禁 file://）；未显式指定 lifecycleMode 时，后台隐藏（headless）自动按 oneshot_inspect 单次抓取快照后释放，窗口态按 live_host 常驻挂起；开启 enableAppBridge 后自动暴露同源 App Bridge v2（/__calcite_bridge__/client.js、/__calcite_bridge__/stream SSE 实时逐字流、/__calcite_bridge__/invoke 同步/异步回包、event 与白名单 blackboard 读写），无需再用工作终端起转发壳或轮询文件。",
        tags: ["工作浏览器", "应用宿主", "持久图", "端口监听", "App Bridge", "SSE"],
      },
      aiPrompt:
        "Use builtin:work-browser as a zero-LLM web app host (headless/dock_tab/standalone_window). Set overrides.workBrowser={displayMode,sourceMode:'file_bundle'|'port_watch'|'url',lifecycleMode:'oneshot_inspect'|'live_host',entryPath|watchPort|url,enableAppBridge,bridgeBlackboardKeys}. Use lifecycleMode='oneshot_inspect' for one-shot verification/snapshots so the run terminates cleanly; use lifecycleMode='live_host' only for persistent interactive apps. With sourceMode='file_bundle' and enableAppBridge=true, the hosted HTML can include <script src=\"/__calcite_bridge__/client.js\"></script> and call window.calciteBridge.invoke({action,input,mode:'sync'|'async',responseNodeUid,responseBlackboardKey}), subscribeStream(cb), sendEvent, readBlackboard, writeBlackboard.",
      presentation: { w: 304, h: 268, accentColor: "#0284C7" },
    },
  ),
  prefab(
    "builtin:loop-driver",
    "循环激发器",
    "确定性代码循环起点（遍历列表 / 固定次数 / 条件循环），配合 return 回环边逐轮驱动并汇总产出",
    "control",
    "repeat",
    "script",
    {
      label: "循环激发器",
      nodeClass: "flow_loop",
      toolMode: "none",
      tools: [],
      outputContract: { mode: "route", routes: ["body", "done"] },
      ports: {
        inputs: [
          { id: "in", label: "初始输入", dataType: "any", role: "required" },
          { id: "loop_back", label: "回环接收", dataType: "any", role: "feedback", optional: true },
        ],
        outputs: [
          { id: "body", label: "循环体", dataType: "any", role: "route", routeKey: "body" },
          { id: "done", label: "循环结束", dataType: "any", role: "route", routeKey: "done" },
        ],
      },
      script: { runtime: "system", command: "", timeoutMs: 10_000 },
      flowLoop: {
        role: "driver",
        mode: "count",
        count: 3,
        maxIterations: 100,
        cooldownMs: 0,
        collectMode: "array_json",
      },
      exposedControls: [
        {
          key: "mode",
          label: "循环模式",
          type: "select",
          defaultValue: "count",
          bindPath: "flowLoop.mode",
          options: [
            { value: "count", label: "固定次数" },
            { value: "for_each", label: "遍历列表" },
            { value: "while", label: "条件循环" },
          ],
          showOnCard: true,
        },
        {
          key: "count",
          label: "循环次数",
          type: "number",
          defaultValue: 3,
          min: 1,
          max: 1000,
          step: 1,
          bindPath: "flowLoop.count",
          showOnCard: true,
        },
      ],
    },
    {
      nameEn: "Loop Driver",
      descriptionEn: "Deterministic code loop controller (count, for_each, while) dispatching body iterations and emitting aggregated output on done.",
      usageHintEn: "Wire 'body' into deterministic nodes and connect a return edge back to 'loop_back'; wire 'done' downstream. Do not wrap AI agents.",
    },
    {
      annotation: {
        summary: "确定性代码循环激发节点（0 Token 驱动批量遍历、重试或状态迭代）",
        notes: "专为脚本、终端、数据处理等确定性功能设计，不建议包裹 AI Agent 节点（AI 循环请走指挥官/督察体系）。",
        tags: ["循环", "迭代", "控制流", "return"],
      },
      aiPrompt:
        "Use builtin:loop-driver for deterministic loops (count/for_each/while). Wire conditional route 'body' to loop body, return edge back to 'loop_back', and route 'done' downstream.",
      presentation: { w: 280, h: 224, accentColor: "#7C3AED" },
    },
  ),
  prefab(
    "builtin:loop-goback",
    "回环节点 (Go Back)",
    "按确定性条件触发 return 连线回到上游状态点，或从 exit 出口放行结束循环",
    "control",
    "undo",
    "script",
    {
      label: "回环 (Go Back)",
      nodeClass: "flow_loop",
      toolMode: "none",
      tools: [],
      outputContract: { mode: "route", routes: ["exit"] },
      ports: {
        inputs: [{ id: "in", label: "状态输入", dataType: "any", role: "required", multiple: true }],
        outputs: [
          { id: "return", label: "回环 (return)", dataType: "any", role: "return" },
          { id: "exit", label: "跳出放行", dataType: "any", role: "route", routeKey: "exit" },
        ],
      },
      script: { runtime: "system", command: "", timeoutMs: 10_000 },
      flowLoop: {
        role: "go_back",
        condition: { kind: "always" },
        maxIterations: 100,
        cooldownMs: 0,
      },
      exposedControls: [
        {
          key: "maxIterations",
          label: "最大回环轮次",
          type: "number",
          defaultValue: 100,
          min: 1,
          max: 10000,
          step: 1,
          bindPath: "flowLoop.maxIterations",
          showOnCard: true,
        },
        {
          key: "cooldownMs",
          label: "回环冷却",
          type: "number",
          defaultValue: 0,
          min: 0,
          max: 60000,
          step: 100,
          unit: "ms",
          bindPath: "flowLoop.cooldownMs",
          showOnCard: true,
        },
      ],
    },
    {
      nameEn: "Go Back (Loop Return)",
      descriptionEn: "Deterministic loop return gate triggering a return edge back to an upstream anchor or exiting via the exit route.",
      usageHintEn: "Connect a 'return' edge from 'return' port to an upstream deterministic ancestor (or loop-driver); wire conditional 'exit' downstream.",
    },
    {
      annotation: {
        summary: "确定性状态回环 / Go Back 节点（通过 return 连线回到指定状态点）",
        notes: "可在 return 连线属性中选择热回环（保留常驻终端/浏览器）或冷回环（重启范围内服务），并支持冷却间隔防空转。",
        tags: ["回环", "go-back", "return", "状态机"],
      },
      aiPrompt:
        "Use builtin:loop-goback at the end of a deterministic loop or recovery branch. Connect a 'return' edge back to an upstream ancestor and optional conditional 'exit' edge downstream.",
      presentation: { w: 256, h: 152, accentColor: "#7C3AED" },
    },
  ),
];
