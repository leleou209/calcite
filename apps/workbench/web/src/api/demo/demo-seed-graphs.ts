/**
 * DemoDaemon seed graph topologies, layouts, prefabs, staleness, and slot entries.
 */
import type {
  EdgeDef,
  GraphTemplateId,
  Layout,
  NodeConfig,
  NodeInstance,
  Prefab,
  SlotEntry,
  StaleState,
  Topology,
} from "../../types.ts";

import { now } from "./demo-constants.ts";

export function node(uid: string, prefabId: string, primitive: NodeInstance["primitive"], overrides: Partial<NodeConfig> = {}): NodeInstance {
  return { uid, prefabId, primitive, overrides, lifecycle: "active", execMode: "active", syncedPrefabVersion: 1 };
}

export function edge(id: string, from: string, to: string, kind: EdgeDef["kind"], extra: Partial<EdgeDef> = {}): EdgeDef {
  return { id, from, to, kind, enabled: true, ...extra };
}

export function topologyMain(): Topology {
  return {
    schemaVersion: 2,
    id: "engineering-line",
    name: "工程交付主线",
    description: "规划 → 检索 → 编码 → 质检 → 交付；带 REJECT 回流与人工闸门。",
    profileTags: ["engineering", "strict-qa"],
    version: 7,
    maxLoopCount: 5,
    blackboard: {
      spec: { key: "spec", title: "项目规范", valueType: "markdown" },
      rules: { key: "rules", title: "编码规则", valueType: "markdown" },
      issues: { key: "issues", title: "开放问题", valueType: "json" },
    },
    nodes: {
      n_source: node("n_source", "builtin:source-task", "source", { label: "任务输入", persona: "接收目标与文件清单", toolMode: "none" }),
      n_planner: node("n_planner", "builtin:planner", "worker", { label: "规划师", persona: "把目标拆成可验收的子任务", toolMode: "readonly", model: "claude-opus-5", blackboardReads: ["spec"], outputContract: { mode: "plan_json", toolName: "submit_plan" } }),
      n_engineer: node("n_engineer", "builtin:engineer", "worker", { label: "代码工程师", persona: "按计划实现并跑测试", toolMode: "readwrite", tools: ["read", "write", "edit", "bash"], model: "claude-sonnet-5-5", blackboardReads: ["spec", "rules"], blackboardWrites: ["issues"] }),
      n_inspector: node("n_inspector", "builtin:inspector", "judge", { label: "质检员", persona: "逐条核对验收标准，不通过必须打回", toolMode: "readonly", model: "claude-opus-5", blackboardReads: ["spec"], outputContract: { mode: "verdict", toolName: "judge_decision", acceptance: ["测试全部通过", "无未处理 TODO", "文件 Diff 已复核"] } }),
      n_sink: node("n_sink", "builtin:sink-artifact", "sink", { label: "交付产物", persona: "原子版本化写入工作区", toolMode: "none" }),
    },
    edges: {
      e1: edge("e1", "n_source", "n_planner", "required"),
      e2: edge("e2", "n_planner", "n_engineer", "required"),
      e3: edge("e3", "n_engineer", "n_inspector", "required"),
      e4: edge("e4", "n_inspector", "n_engineer", "reject", { label: "REJECT 回流" }),
      e5: edge("e5", "n_inspector", "n_sink", "required"),
      e6: edge("e6", "n_planner", "n_sink", "optional", { label: "PLAN 摘要" }),
    },
  };
}

export function topologyFast(): Topology {
  return {
    schemaVersion: 2,
    id: "fast-prototype",
    name: "快速原型线",
    description: "单工程师 + 轻量验收，用于快速试验。",
    profileTags: ["fast", "prototype"],
    version: 3,
    maxLoopCount: 2,
    blackboard: { spec: { key: "spec", title: "项目规范", valueType: "markdown" } },
    nodes: {
      n_source: node("n_source", "builtin:source-task", "source", { label: "目标", toolMode: "none" }),
      n_engineer: node("n_engineer", "builtin:engineer", "worker", { label: "全栈工程师", persona: "快速实现", toolMode: "readwrite", tools: ["read", "write", "bash"] }),
      n_inspector: node("n_inspector", "builtin:inspector", "judge", { label: "轻量验收", persona: "只看能否跑通", toolMode: "readonly", outputContract: { mode: "verdict", toolName: "judge_decision" } }),
      n_sink: node("n_sink", "builtin:sink-artifact", "sink", { label: "产物", toolMode: "none" }),
    },
    edges: {
      f1: edge("f1", "n_source", "n_engineer", "required"),
      f2: edge("f2", "n_engineer", "n_inspector", "required"),
      f3: edge("f3", "n_inspector", "n_engineer", "reject"),
      f4: edge("f4", "n_inspector", "n_sink", "required"),
    },
  };
}

export function layout(graphId: string, positions: Record<string, { x: number; y: number }>): Layout {
  return {
    schemaVersion: 1,
    graphId,
    nodes: Object.fromEntries(Object.entries(positions).map(([uid, p]) => [uid, { ...p, w: 184, h: 92 }])),
    viewport: { tx: 0, ty: 0, scale: 1 },
  };
}

// ── Wave 3 模板：与 docs/waves/wave-03/02 的 uid / 连线 / 初始坐标逐条对齐 ──

/** 标准 5 节点多循环开发闭环（含 REJECT 回流），节点尺寸 184×92、横向宽间距。 */
export function topologyMultiLoopDev(id: string, name: string): Topology {
  return {
    schemaVersion: 2,
    id,
    name,
    description: "任务 → 规划 → 编码 → 质检（REJECT 回流）→ 交付；默认最多循环 3 轮。",
    profileTags: ["engineering", "multi-loop", "template"],
    version: 1,
    maxLoopCount: 3,
    blackboard: {
      plan: { key: "plan", title: "施工计划", valueType: "markdown" },
      acceptance_notes: { key: "acceptance_notes", title: "验收纪要", valueType: "markdown" },
    },
    nodes: {
      n_source: node("n_source", "builtin:source-task", "source", { label: "任务输入", toolMode: "none" }),
      n_planner: node("n_planner", "builtin:planner", "worker", {
        label: "规划师",
        toolMode: "readonly",
        blackboardWrites: ["plan"],
        persona: "将用户需求拆解为清晰可执行的文件清单与验收标准，并写入黑板 plan 键。",
      }),
      n_engineer: node("n_engineer", "builtin:engineer", "worker", {
        label: "代码工程师",
        toolMode: "readwrite",
        snapshotBeforeRun: true,
        blackboardReads: ["plan"],
        tools: ["read", "write", "edit", "bash"],
        persona: "按计划在工作区编写代码与单测，务必运行测试验证通过后再交付；若收到验收打回意见，逐条定位根因修复。",
      }),
      n_inspector: node("n_inspector", "builtin:inspector", "judge", {
        label: "质检员",
        toolMode: "readonly",
        blackboardReads: ["plan"],
        outputContract: {
          mode: "verdict",
          toolName: "judge_decision",
          acceptance: ["目标文件已真实落盘工作区", "自动化测试全部通过无报错", "边界条件与需求一致"],
        },
        persona: "只读核查工作区代码与测试证据，逐条验证验收条款并调用 judge_decision 提交 PASS 或 REJECT（不通过必须给出具体可修复理由）。",
      }),
      n_sink: node("n_sink", "builtin:sink-artifact", "sink", { label: "交付产物", toolMode: "none" }),
    },
    edges: {
      e1: edge("e1", "n_source", "n_planner", "required"),
      e2: edge("e2", "n_planner", "n_engineer", "required"),
      e3: edge("e3", "n_engineer", "n_inspector", "required"),
      e4: edge("e4", "n_inspector", "n_engineer", "reject", { label: "REJECT 回流" }),
      e5: edge("e5", "n_inspector", "n_sink", "required"),
    },
  };
}

/** 双分支并行执行 + 汇合验收，用于验证并发加速比。 */
export function topologyParallelReview(id: string, name: string): Topology {
  return {
    schemaVersion: 2,
    id,
    name,
    description: "双工程师 worktree 并行 → AND 汇合质检 → 交付；用于验证并发加速比。",
    profileTags: ["engineering", "parallel", "template"],
    version: 1,
    maxLoopCount: 2,
    blackboard: {
      plan: { key: "plan", title: "施工计划", valueType: "markdown" },
      acceptance_notes: { key: "acceptance_notes", title: "验收纪要", valueType: "markdown" },
    },
    nodes: {
      n_source: node("n_source", "builtin:source-task", "source", { label: "任务输入", toolMode: "none" }),
      n_worker_a: node("n_worker_a", "builtin:engineer", "worker", {
        label: "并行工程师 A",
        toolMode: "readwrite",
        workspaceIsolation: "worktree",
        snapshotBeforeRun: true,
        tools: ["read", "write", "edit", "bash"],
        persona: "在独立 worktree 中实现 A 区模块与单测，测试全绿后交付。",
      }),
      n_worker_b: node("n_worker_b", "builtin:engineer", "worker", {
        label: "并行工程师 B",
        toolMode: "readwrite",
        workspaceIsolation: "worktree",
        snapshotBeforeRun: true,
        tools: ["read", "write", "edit", "bash"],
        persona: "在独立 worktree 中实现 B 区模块与单测，测试全绿后交付。",
      }),
      n_inspector: node("n_inspector", "builtin:inspector", "judge", {
        label: "汇合质检员",
        toolMode: "readonly",
        joinPolicy: "AND",
        outputContract: {
          mode: "verdict",
          toolName: "judge_decision",
          acceptance: ["两支分支均已完成", "测试全部通过", "worktree 合并无冲突"],
        },
        persona: "等两支并行分支全部完成（AND 汇合）后，逐条验收合并结果并给出 PASS 或 REJECT。",
      }),
      n_sink: node("n_sink", "builtin:sink-artifact", "sink", { label: "交付产物", toolMode: "none" }),
    },
    edges: {
      e1: edge("e1", "n_source", "n_worker_a", "required"),
      e2: edge("e2", "n_source", "n_worker_b", "required"),
      e3: edge("e3", "n_worker_a", "n_inspector", "required"),
      e4: edge("e4", "n_worker_b", "n_inspector", "required"),
      e5: edge("e5", "n_inspector", "n_worker_a", "reject", { label: "REJECT 回流" }),
      e6: edge("e6", "n_inspector", "n_sink", "required"),
    },
  };
}

/** W5-1：带「需求助手（ask_human）」的多循环交付闭环。 */
export function topologyAssistantToDelivery(id: string, name: string): Topology {
  return {
    schemaVersion: 2,
    id,
    name,
    description: "需求助手先访谈澄清 → 规划 → 编码 → 质检（REJECT 回流）→ 交付；直接产出可运行代码与 delivery.md。",
    profileTags: ["engineering", "assistant", "hitl", "template"],
    version: 1,
    maxLoopCount: 3,
    blackboard: {
      requirements: { key: "requirements", title: "需求纪要", valueType: "markdown" },
      plan: { key: "plan", title: "施工计划", valueType: "markdown" },
    },
    nodes: {
      n_source: node("n_source", "builtin:source-task", "source", { label: "任务输入", toolMode: "none" }),
      n_assistant: node("n_assistant", "builtin:assistant-spec", "worker", {
        label: "需求助手",
        toolMode: "custom",
        tools: ["ask_human"],
        blackboardWrites: ["requirements"],
        persona: "用亲切的中文访谈澄清目标、范围与验收标准；信息不足时调用 ask_human 提问，确认后输出结构化需求。",
      }),
      n_planner: node("n_planner", "builtin:planner", "worker", {
        label: "规划师",
        toolMode: "readonly",
        blackboardReads: ["requirements"],
        blackboardWrites: ["plan"],
        persona: "基于需求纪要拆解可执行的实现步骤与文件清单。",
      }),
      n_engineer: node("n_engineer", "builtin:engineer", "worker", {
        label: "代码工程师",
        toolMode: "readwrite",
        snapshotBeforeRun: true,
        blackboardReads: ["plan"],
        tools: ["read", "write", "edit", "bash"],
        persona: "按计划编写代码与单测，运行测试确认通过；收到打回意见时逐条修复。",
      }),
      n_inspector: node("n_inspector", "builtin:inspector", "judge", {
        label: "质检员",
        toolMode: "readonly",
        blackboardReads: ["plan"],
        outputContract: {
          mode: "verdict",
          toolName: "judge_decision",
          acceptance: ["需求条目全部覆盖", "自动化测试全部通过", "delivery.md 已生成"],
        },
        persona: "逐条核对需求与测试证据，通过则 PASS，否则给出可修复的 REJECT 理由。",
      }),
      n_sink: node("n_sink", "builtin:sink-artifact", "sink", { label: "交付产物", toolMode: "none" }),
    },
    edges: {
      e1: edge("e1", "n_source", "n_assistant", "required"),
      e2: edge("e2", "n_assistant", "n_planner", "required"),
      e3: edge("e3", "n_planner", "n_engineer", "required"),
      e4: edge("e4", "n_engineer", "n_inspector", "required"),
      e5: edge("e5", "n_inspector", "n_engineer", "reject", { label: "REJECT 回流" }),
      e6: edge("e6", "n_inspector", "n_sink", "required"),
    },
  };
}

export function templateTopology(template: GraphTemplateId | string, id: string, name: string): Topology | null {
  if (template === "multi_loop_dev") return topologyMultiLoopDev(id, name);
  if (template === "parallel_review") return topologyParallelReview(id, name);
  if (template === "assistant_to_delivery") return topologyAssistantToDelivery(id, name);
  return null;
}

export function templateLayout(template: GraphTemplateId | string, graphId: string): Layout | null {
  if (template === "multi_loop_dev") {
    return layout(graphId, {
      n_source: { x: 40, y: 220 },
      n_planner: { x: 320, y: 120 },
      n_engineer: { x: 600, y: 220 },
      n_inspector: { x: 880, y: 120 },
      n_sink: { x: 1160, y: 220 },
    });
  }
  if (template === "assistant_to_delivery") {
    return layout(graphId, {
      n_source: { x: 40, y: 240 },
      n_assistant: { x: 300, y: 220 },
      n_planner: { x: 580, y: 120 },
      n_engineer: { x: 860, y: 220 },
      n_inspector: { x: 1140, y: 120 },
      n_sink: { x: 1420, y: 220 },
    });
  }
  if (template === "parallel_review") {
    return layout(graphId, {
      n_source: { x: 40, y: 220 },
      n_worker_a: { x: 360, y: 100 },
      n_worker_b: { x: 360, y: 320 },
      n_inspector: { x: 680, y: 220 },
      n_sink: { x: 980, y: 220 },
    });
  }
  return null;
}

export function prefabs(): Prefab[] {
  const def = (id: string, name: string, primitive: Prefab["primitive"], category: string, description: string, defaults: Partial<NodeConfig> = {}): Prefab => ({
    id,
    name,
    primitive,
    category,
    description,
    icon: primitive,
    version: 1,
    defaults,
    builtin: id.startsWith("builtin:"),
  });
  return [
    def("builtin:source-task", "任务输入", "source", "boundary", "接收目标、参数与文件清单。", { toolMode: "none" }),
    def("builtin:assistant-spec", "需求助手", "worker", "agent", "把主题变成可验收的结构化需求。", { toolMode: "readonly", outputContract: { mode: "spec_json", toolName: "submit_spec" } }),
    def("builtin:planner", "规划师", "worker", "agent", "拆解子任务，产出 plan JSON。", { toolMode: "readonly", outputContract: { mode: "plan_json", toolName: "submit_plan" } }),
    def("builtin:reader", "检索员", "worker", "agent", "只读检索代码与文档。", { toolMode: "readonly", tools: ["read", "grep", "find", "ls"] }),
    def("builtin:engineer", "代码工程师", "worker", "agent", "读写代码并执行测试。", { toolMode: "readwrite", tools: ["read", "write", "edit", "bash"] }),
    def("builtin:inspector", "质检员", "judge", "judge", "逐条核对验收标准，可打回。", { toolMode: "readonly", outputContract: { mode: "verdict", toolName: "judge_decision" } }),
    def("builtin:router", "路由裁判", "judge", "judge", "输出 route 选择条件分支。", { toolMode: "readonly", outputContract: { mode: "route", toolName: "judge_decision" } }),
    def("builtin:script-test", "测试脚本", "script", "control", "确定性执行测试命令。", { toolMode: "none", script: { command: "npm test", testFramework: "jest" } }),
    def("builtin:gate-approve", "人工闸门", "gate", "control", "挂起等待人工审批/修改负载。", { toolMode: "none", gate: { promptTemplate: "请审批 {nodeUid} 的产出", allowEditPayload: true } }),
    def("builtin:sink-artifact", "产物汇", "sink", "boundary", "原子版本化写入文件。", { toolMode: "none" }),
    {
      ...def(
        "builtin:chamber",
        "子流程（内联封装）",
        "subgraph",
        "control",
        "可展开的芯片式内联子图容器，支持任意层级嵌套、独立输入/输出总排与局部封装复用。",
        {
          label: "子流程",
          toolMode: "none",
          tools: [],
          outputContract: { mode: "text" },
          ports: {
            inputs: [{ id: "in", label: "主输入", dataType: "any", role: "required", multiple: true }],
            outputs: [{ id: "out", label: "主输出", dataType: "text", role: "normal" }],
          },
          subgraph: {
            mode: "chamber",
            targetGraphId: "",
            inputMap: {},
            outputMap: {},
          },
        },
      ),
      icon: "cpu",
    },
    {
      ...def(
        "builtin:trigger-schedule",
        "定时触发器",
        "source",
        "boundary",
        "按 Cron 表达式、固定间隔或一次性时刻自动唤醒下游运行。",
        {
          label: "定时触发器",
          nodeClass: "trigger",
          toolMode: "none",
          tools: [],
          source: { active: true, mode: "text", defaultContent: "" },
          trigger: {
            kind: "schedule",
            enabled: false,
            schedule: { mode: "cron", cron: "0 9 * * *", timezone: "local", misfirePolicy: "skip" },
            concurrencyPolicy: "skip",
            maxQueueDepth: 5,
            onFailure: "notify",
            runMode: "from_trigger",
          },
          ports: {
            inputs: [],
            outputs: [
              { id: "out", label: "触发载荷", dataType: "text", role: "artifact" },
              { id: "meta", label: "调度元信息", dataType: "json", role: "artifact" },
            ],
          },
        },
      ),
      icon: "trigger",
    },
    {
      ...def(
        "builtin:trigger-file-watch",
        "文件监听触发器",
        "source",
        "boundary",
        "监听工作区或挂载目录文件增删改事件并推送变更清单。",
        {
          label: "文件监听触发器",
          nodeClass: "trigger",
          toolMode: "none",
          tools: [],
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
      ),
      icon: "trigger",
    },
    {
      ...def(
        "builtin:trigger-webhook",
        "Webhook 触发器",
        "source",
        "boundary",
        "暴露受密钥或 HMAC-SHA256 鉴权的本地 HTTP Webhook 入口。",
        {
          label: "Webhook 触发器",
          nodeClass: "trigger",
          toolMode: "none",
          tools: [],
          source: { active: true, mode: "text", defaultContent: "" },
          trigger: {
            kind: "webhook",
            enabled: false,
            webhook: { authMode: "bearer", allowedMethods: ["POST"], maxBodyBytes: 262_144, rateLimitPerMin: 30 },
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
      ),
      icon: "trigger",
    },
    def("ws:strict-review", "严格评审变体", "judge", "judge", "更严格的验收：要求证据链。", { toolMode: "readonly", outputContract: { mode: "verdict", toolName: "judge_decision", acceptance: ["证据链完整", "测试全部通过"] } }),
  ];
}

export function mainStaleness(): Record<string, StaleState> {
  return {
    n_source: { nodeUid: "n_source", status: "fresh", latestEntry: 1, reasons: [] },
    n_planner: { nodeUid: "n_planner", status: "stale", latestEntry: 1, reasons: [{ code: "node_config_changed", detail: "模型从 sonnet 改为 opus" }] },
    n_engineer: { nodeUid: "n_engineer", status: "stale", latestEntry: 3, reasons: [{ code: "upstream_stale", sourceId: "n_planner", detail: "上游规划师已修改" }, { code: "upstream_output_changed", sourceId: "n_planner", detail: "plan 输入哈希变化" }] },
    n_inspector: { nodeUid: "n_inspector", status: "stale", latestEntry: 2, reasons: [{ code: "upstream_stale", sourceId: "n_engineer", detail: "代码产物已变化" }] },
    n_sink: { nodeUid: "n_sink", status: "empty", reasons: [{ code: "never_executed", detail: "节点尚无留档" }] },
  };
}

export function entriesFor(nodeUid: string): SlotEntry[] {
  const base = (entry: number, status: string, output: SlotEntry["output"], assurance: SlotEntry["assurance"], costUsd: number): SlotEntry => ({
    entry,
    status,
    timestamp: now - (4 - entry) * 60000,
    inputsByEdge: {
      e2: { fromNodeUid: "n_planner", fromEntry: 1, edgeKind: "required", content: "1. 建立项目骨架\n2. 实现端口校验\n3. 补非法端口用例" },
    },
    output,
    cost: { inputTokens: 1200 + entry * 80, outputTokens: 340 + entry * 20, cacheReadTokens: 600, estimatedUsd: costUsd, durationMs: 4200 + entry * 300, model: "claude-opus-5" },
    assurance,
    toolTraceIds: [`trace-${nodeUid}-${entry}-1`],
    workspaceSnapBefore: `refs/calcite/snaps/run-demo/${nodeUid}-before-${entry}`,
    workspaceSnapAfter: `refs/calcite/snaps/run-demo/${nodeUid}-after-${entry}`,
  });
  if (nodeUid === "n_inspector") {
    return [
      base(1, "rejected", { content: "验收未通过：缺少非法端口用例。", verdict: "REJECT", reason: "缺少非法端口用例", conditions: [{ criterion: "测试全部通过", met: false }] }, "correlated", 0.04),
      base(2, "completed", { content: "验收通过。", verdict: "PASS", conditions: [{ criterion: "测试全部通过", met: true, evidenceRef: "trace-n_engineer-3-1" }, { criterion: "无未处理 TODO", met: true, evidenceRef: "trace-n_engineer-3-2" }, { criterion: "文件 Diff 已复核", met: true }] }, "attested", 0.06),
    ];
  }
  if (nodeUid === "n_engineer") {
    return [
      base(1, "completed", { content: "已建立骨架与端口校验初稿。" }, "recorded", 0.18),
      base(2, "completed", { content: "已补非法端口用例，测试 12/12 通过。" }, "correlated", 0.22),
      base(3, "completed", { content: "按 REJECT 意见补齐边界用例，测试 15/15 通过。" }, "attested", 0.21),
    ];
  }
  if (nodeUid === "n_planner") {
    return [base(1, "completed", { content: "计划已提交", plan: ["建立骨架", "实现端口校验", "补非法端口用例"] }, "recorded", 0.09)];
  }
  return [];
}

