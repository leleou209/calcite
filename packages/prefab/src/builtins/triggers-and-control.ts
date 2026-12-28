/**
 * @calcite/prefab —— 封包分流与自动化触发器预制件（6 个）。
 */
import type { NodePrefabDef } from "@calcite/contract";
import { prefab } from "./helpers.ts";

export const TRIGGER_AND_CONTROL_PREFABS: readonly NodePrefabDef[] = [
  prefab(
    "builtin:bundle-pack",
    "封包 / 闭包合包器",
    "零模型确定性合包：将多路输入打包为同类合并闭包（collection）或异构封包（packet）透传下游",
    "control",
    "layers",
    "script",
    {
      label: "封包合包器",
      nodeClass: "bundle_ops",
      toolMode: "none",
      tools: [],
      outputContract: { mode: "text" },
      ports: {
        inputs: [
          { id: "item_1", label: "槽位 1", dataType: "any", role: "required", multiple: true, bundleMode: "packet" },
          { id: "item_2", label: "槽位 2", dataType: "any", role: "optional", multiple: true, optional: true, bundleMode: "packet" },
        ],
        outputs: [{ id: "bundle", label: "封包输出", dataType: "bundle", role: "normal", bundleMode: "packet" }],
      },
      script: { runtime: "system", command: "", timeoutMs: 10_000 },
      bundleOps: {
        mode: "pack",
        packStrategy: "packet",
      },
    },
    {
      nameEn: "Bundle Packer",
      descriptionEn: "Zero-LLM packer combining inputs into a collection or heterogeneous packet",
      usageHintEn: "Inputs: item_1, item_2; output: bundle. Set overrides.bundleOps.packStrategy ('collection'|'packet').",
    },
  ),
  prefab(
    "builtin:bundle-unpack",
    "封包拆包器",
    "零模型确定性拆包：将封包按数据类型（文本/图像/文档/JSON）或 JSON 字段拆分为多路独立输出",
    "control",
    "split",
    "script",
    {
      label: "封包拆包器",
      nodeClass: "bundle_ops",
      toolMode: "none",
      tools: [],
      outputContract: { mode: "text" },
      ports: {
        inputs: [{ id: "bundle", label: "封包输入", dataType: "bundle", role: "required", multiple: true }],
        outputs: [
          { id: "text", label: "文本流", dataType: "text", role: "normal" },
          { id: "image", label: "图像流", dataType: "image", role: "normal" },
          { id: "file", label: "文件流", dataType: "file", role: "normal" },
        ],
      },
      script: { runtime: "system", command: "", timeoutMs: 10_000 },
      bundleOps: {
        mode: "unpack",
        unpackStrategy: "by_type",
        unpackFields: [],
      },
    },
    {
      nameEn: "Bundle Unpacker",
      descriptionEn: "Zero-LLM unpacker splitting a bundle by data type or JSON fields",
      usageHintEn: "Input: bundle; outputs: text, image, file. Set overrides.bundleOps={mode:'unpack',unpackStrategy}.",
    },
  ),
  prefab(
    "builtin:bundle-switch",
    "条件分流器",
    "零模型条件分流闸：按关键词 / 正则 / 数据类型 / JSON 字段把数据精准路由到对应分支出口",
    "control",
    "git-branch",
    "script",
    {
      label: "条件分流器",
      nodeClass: "bundle_ops",
      toolMode: "none",
      tools: [],
      outputContract: { mode: "text" },
      ports: {
        inputs: [{ id: "in", label: "输入流", dataType: "any", role: "required" }],
        outputs: [
          { id: "branch_a", label: "分支 A", dataType: "any", role: "route", routeKey: "branch_a" },
          { id: "branch_b", label: "分支 B", dataType: "any", role: "route", routeKey: "branch_b" },
          { id: "default", label: "默认兜底", dataType: "any", role: "route", routeKey: "default" },
        ],
      },
      script: { runtime: "system", command: "", timeoutMs: 10_000 },
      bundleOps: {
        mode: "switch",
        defaultPortId: "default",
        rules: [
          { id: "rule_a", label: "命中分支 A", portId: "branch_a", matchType: "contains", value: "" },
          { id: "rule_b", label: "命中分支 B", portId: "branch_b", matchType: "contains", value: "" },
        ],
      },
    },
    {
      nameEn: "Bundle Switch",
      descriptionEn: "Zero-LLM conditional switch routing payloads to branch_a/branch_b/default",
      usageHintEn: "Input: in; outputs: branch_a, branch_b, default. Configure overrides.bundleOps.rules[].",
    },
  ),
  prefab(
    "builtin:trigger-schedule",
    "定时触发器",
    "按 Cron 表达式、固定间隔或一次性时刻自动唤醒本图下游运行，推送结构化时间与载荷上下文",
    "boundary",
    "trigger",
    "source",
    {
      label: "定时触发器",
      nodeClass: "trigger",
      toolMode: "none",
      tools: [],
      snapshotBeforeRun: false,
      source: { active: true, mode: "text", defaultContent: "" },
      trigger: {
        kind: "schedule",
        enabled: false,
        schedule: {
          mode: "cron",
          cron: "0 9 * * *",
          timezone: "local",
          misfirePolicy: "skip",
          misfireGraceMs: 86_400_000,
        },
        concurrencyPolicy: "skip",
        maxQueueDepth: 5,
        onFailure: "notify",
        runMode: "from_trigger",
        payloadTemplate: "",
      },
      ports: {
        inputs: [],
        outputs: [
          { id: "out", label: "触发载荷", dataType: "text", role: "artifact" },
          { id: "meta", label: "调度元信息", dataType: "json", role: "artifact" },
        ],
      },
    },
    {
      nameEn: "Schedule Trigger",
      descriptionEn:
        "Fires this graph automatically on a 5-field Cron schedule, fixed interval, or one-shot timestamp and pushes trigger payload downstream.",
      usageHintEn:
        "Configure overrides.trigger.schedule (mode: cron|interval|once, cron/intervalSec/onceAtIso, timezone, misfirePolicy) and set enabled=true to arm.",
    },
    {
      annotation: {
        summary: "按 Cron / 固定间隔 / 一次性时间定时唤醒工作流，自动登记到左侧栏所属图谱文件夹",
        notes: "新拖入画布默认处于暂停态（enabled=false），避免未配置完毕即触发。支持时区、休眠错过补偿（misfire）与并发防重入控制。",
        tags: ["触发器", "定时", "schedule", "cron", "trigger"],
      },
      aiPrompt:
        "Use builtin:trigger-schedule as a graph entry node for cron/interval/one-shot scheduled runs. Configure overrides.trigger.schedule and connect outputs 'out' / 'meta' downstream.",
      presentation: { w: 256, h: 146, accentColor: "#DB2777" },
    },
  ),
  prefab(
    "builtin:trigger-file-watch",
    "文件监听触发器",
    "监听工作区或外部挂载目录的文件增删改事件（支持 Glob 过滤与防抖），自动唤醒下游处理",
    "boundary",
    "trigger",
    "source",
    {
      label: "文件监听触发器",
      nodeClass: "trigger",
      toolMode: "none",
      tools: [],
      snapshotBeforeRun: false,
      source: { active: true, mode: "text", defaultContent: "" },
      trigger: {
        kind: "file_watch",
        enabled: false,
        fileWatch: {
          watchRoot: "workspace",
          subpath: "",
          includeGlobs: ["**/*"],
          excludeGlobs: [],
          events: ["create", "modify"],
          debounceMs: 1200,
          cooldownMs: 3000,
        },
        concurrencyPolicy: "skip",
        maxQueueDepth: 5,
        onFailure: "notify",
        runMode: "from_trigger",
      },
      ports: {
        inputs: [],
        outputs: [
          { id: "out", label: "变更摘要", dataType: "text", role: "artifact" },
          { id: "files", label: "文件清单", dataType: "json", role: "artifact" },
          { id: "meta", label: "监听元信息", dataType: "json", role: "artifact" },
        ],
      },
    },
    {
      nameEn: "File Watch Trigger",
      descriptionEn:
        "Watches workspace or mounted directories for file create/modify/delete events with glob filtering, debounce, and loop suppression.",
      usageHintEn:
        "Configure overrides.trigger.fileWatch (watchRoot: workspace|mount, mountAlias, subpath, includeGlobs, debounceMs) and set enabled=true to arm.",
    },
    {
      annotation: {
        summary: "监听工作区或 @mount 目录的文件变化，防抖汇总后向工作流推送变更文件清单",
        notes: "内置强制排除 .calcite / .git / node_modules 与临时文件，并带防抖和运行期自写抑制，防止工作流写文件造成无限循环。",
        tags: ["触发器", "感知", "监听", "文件", "trigger", "sensor", "listener"],
      },
      aiPrompt:
        "Use builtin:trigger-file-watch to trigger a workflow on workspace or mounted directory file changes. Configure overrides.trigger.fileWatch and wire 'out' or 'files' downstream.",
      presentation: { w: 256, h: 152, accentColor: "#DB2777" },
    },
  ),
  prefab(
    "builtin:trigger-webhook",
    "Webhook 触发器",
    "暴露受密钥或 HMAC-SHA256 鉴权的本地 HTTP Webhook 入口，接收外部 POST/PUT 载荷唤醒工作流",
    "boundary",
    "trigger",
    "source",
    {
      label: "Webhook 触发器",
      nodeClass: "trigger",
      toolMode: "none",
      tools: [],
      snapshotBeforeRun: false,
      source: { active: true, mode: "text", defaultContent: "" },
      trigger: {
        kind: "webhook",
        enabled: false,
        webhook: {
          authMode: "bearer",
          allowedMethods: ["POST"],
          maxBodyBytes: 262_144,
          rateLimitPerMin: 30,
        },
        concurrencyPolicy: "queue",
        maxQueueDepth: 5,
        onFailure: "notify",
        runMode: "from_trigger",
      },
      ports: {
        inputs: [],
        outputs: [
          { id: "out", label: "请求正文", dataType: "text", role: "artifact" },
          { id: "headers", label: "请求头与参数", dataType: "json", role: "artifact" },
          { id: "meta", label: "Webhook 元信息", dataType: "json", role: "artifact" },
        ],
      },
    },
    {
      nameEn: "Webhook Trigger",
      descriptionEn:
        "Exposes an authenticated local HTTP webhook endpoint (Bearer, Header Token, or HMAC-SHA256) that feeds incoming payloads into the graph.",
      usageHintEn:
        "Configure overrides.trigger.webhook (authMode, allowedMethods, rateLimitPerMin, responseMode: 'async_202'|'sync_json'|'sse_stream', syncTimeoutMs, responseNodeUid, responseBlackboardKey). Secrets are stored isolated in .calcite/automations/secrets.json.",
    },
    {
      annotation: {
        summary: "通过受鉴权的本地 HTTP Webhook 接收外部事件或脚本推送并唤醒工作流",
        notes: "密钥独立存储于本机 0600 隔离文件，永不落入 graph.json 或导出包；支持 responseMode='async_202'（默认异步 202）、'sync_json'（阻塞等指定节点或整图结束 200 返回结果）与 'sse_stream'（实时 SSE 流式推送 node_delta 与完成事件）。",
        tags: ["触发器", "webhook", "事件", "trigger", "listener", "sync", "sse"],
      },
      aiPrompt:
        "Use builtin:trigger-webhook as an authenticated local HTTP webhook entry node. Configure overrides.trigger.webhook (supports responseMode: 'async_202' | 'sync_json' | 'sse_stream', syncTimeoutMs, responseNodeUid, responseBlackboardKey) and wire 'out', 'headers', and 'meta' downstream.",
      presentation: { w: 256, h: 152, accentColor: "#DB2777" },
    },
  ),
];
