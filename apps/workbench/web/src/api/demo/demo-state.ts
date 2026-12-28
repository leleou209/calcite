/**
 * DemoDaemonState — mutable in-memory state container shared across DemoDaemon domain handlers.
 */
import type {
  ArtifactSummary,
  BlackboardEntry,
  Branch,
  Diagnostic,
  GateRequest,
  Layout,
  McpServerConfig,
  ModelCatalogItem,
  ModelDefaultsConfig,
  MountEntry,
  NodeConfig,
  Prefab,
  ProviderSummary,
  RunView,
  SlotEntry,
  SlotMeta,
  StaleState,
  Topology,
} from "../../types.ts";

import type {
  AssistantStreamEvent,
  AssistantThreadDetail,
  ProjectSummary,
  TransportEvent,
} from "../transport.ts";

import { type SelectionImagePayload } from "../../lib/conversation-annotations.ts";

import { DemoGovernance } from "../demo-governance.ts";

import { DemoTriggersEngine } from "../demo-triggers.ts";

import { DemoNetworkAccountsState } from "../demo-network-accounts.ts";

import {
  DemoRpcError,
  now,
  type DemoMountNode,
} from "./demo-constants.ts";

import {
  entriesFor,
  layout,
  mainStaleness,
  node,
  prefabs,
  topologyFast,
  topologyMain,
} from "./demo-seed-graphs.ts";

import { emitGraphEvent, makeEphemeral } from "./demo-events-run.ts";

import { makeRunView, makeEvents } from "./demo-run-builders.ts";

import { seedAssistantThread } from "./demo-assistant-handlers.ts";

import {
  apply,
  seedVersionHistory,
  rememberVersion,
  seedProjects,
} from "./demo-workspace-handlers.ts";

import { seedMounts } from "./demo-mounts-handlers.ts";

import { seedMcpServers, seedModelProviders } from "./demo-tools-models-handlers.ts";

export class DemoDaemonState {
  readonly mode = "demo" as const;
  readonly graphs = new Map<string, Topology>();
  readonly layouts = new Map<string, Layout>();
  readonly versions = new Map<string, Array<{ version: number; timestamp: number; message?: string }>>();
  readonly prefabList: Prefab[] = prefabs();
  readonly staleness = new Map<string, Record<string, StaleState>>();
  readonly slotEntries = new Map<string, Record<string, SlotEntry[]>>();
  readonly branches = new Map<string, Branch[]>();
  readonly activeBranches = new Map<string, string>();
  readonly blackboards = new Map<string, Record<string, BlackboardEntry>>();
  readonly runs = new Map<string, RunView>();
  readonly runEvents = new Map<string, TransportEvent[]>();
  /** 每次 graph.apply / restore / snapshot 的不可变版本拓扑快照（支撑时间旅行恢复）。 */
  readonly topologyVersions = new Map<string, Map<number, Topology>>();
  /** 幂等键 → 版本（apply / restore 共用）。 */
  readonly idempotency = new Map<string, Map<string, number>>();
  /** 草稿态就地覆盖计数器（每次 minor/draft apply 递增，归档 snapshot 后归零）。 */
  readonly draftMinorSeq = new Map<string, number>();
  /** graph.snapshot 幂等键缓存。 */
  readonly snapshotIdempotency = new Map<string, Map<string, number>>();
  readonly gates: GateRequest[] = [];
  readonly pins = new Map<string, NonNullable<SlotMeta["pin"]>>();
  readonly demoSpecialists = new Map<string, Record<string, unknown>>([
    [
      "wechat",
      {
        profile: {
          appId: "wechat",
          displayName: "微信专员",
          displayNameEn: "WeChat Specialist",
          processHint: "Weixin",
          preferredChannel: "l2_vision",
          backend: "host_cua",
          concurrency: 1,
          enabled: true,
          manualVaultPath: "应用控制说明/微信-WeChat4.md",
          kbBookId: "wechat4",
          safetyPolicy: {
            mode: "autonomous_guarded",
            allowedTargets: ["文件传输助手"],
            forbiddenActions: ["转账", "支付", "发红包", "删除聊天记录"],
            customGuidance: "发消息前核对聊天标题；非白名单真实联系人且未确认时返回 needs_confirmation。",
          },
          builtin: true,
          updatedAt: Date.now(),
        },
        state: "idle",
        queuedTickets: [],
        recentTickets: [],
        stats: { totalTickets: 0, executed: 0, needsConfirmation: 0, refused: 0, failed: 0, avgDurationMs: 0 },
      },
    ],
    [
      "netease",
      {
        profile: {
          appId: "netease",
          displayName: "网易云音乐专员",
          displayNameEn: "NetEase Music Specialist",
          processHint: "cloudmusic",
          preferredChannel: "l1_uia",
          backend: "host_cua",
          concurrency: 1,
          enabled: true,
          manualVaultPath: "应用控制说明/网易云音乐-NetEase.md",
          kbBookId: "netease-cloud-music",
          safetyPolicy: {
            mode: "autonomous_guarded",
            allowedTargets: ["最近播放", "我喜欢的音乐"],
            forbiddenActions: ["开通会员", "支付", "删除歌单"],
            customGuidance: "优先 L1 纯后台 UIA 读取歌单与曲目，避免误触外放。",
          },
          builtin: true,
          updatedAt: Date.now(),
        },
        state: "idle",
        queuedTickets: [],
        recentTickets: [],
        stats: { totalTickets: 0, executed: 0, needsConfirmation: 0, refused: 0, failed: 0, avgDurationMs: 0 },
      },
    ],
    [
      "zcode",
      {
        profile: {
          appId: "zcode",
          displayName: "ZCode 专员",
          displayNameEn: "ZCode Specialist",
          processHint: "ZCode",
          preferredChannel: "l1_uia",
          backend: "host_cua",
          concurrency: 1,
          enabled: true,
          manualVaultPath: "应用控制说明/ZCode.md",
          kbBookId: "zcode",
          safetyPolicy: {
            mode: "autonomous_guarded",
            allowedTargets: ["项目列表", "任务列表", "当前对话"],
            forbiddenActions: ["强停正在运行的任务", "删除任务"],
            customGuidance: "优先 L1 零截图 UIA 读取项目与任务进展。",
          },
          builtin: true,
          updatedAt: Date.now(),
        },
        state: "idle",
        queuedTickets: [],
        recentTickets: [],
        stats: { totalTickets: 0, executed: 0, needsConfirmation: 0, refused: 0, failed: 0, avgDurationMs: 0 },
      },
    ],
  ]);
  readonly artifacts: ArtifactSummary[] = [
    { path: "src/portcheck.ts", version: 3, producerNodeUid: "n_engineer", updatedAt: now - 60000, size: 4221 },
    { path: "tests/portcheck.test.ts", version: 3, producerNodeUid: "n_engineer", updatedAt: now - 58000, size: 8110 },
    { path: "artifacts/report.md", version: 1, producerNodeUid: "n_inspector", updatedAt: now - 30000, size: 1902 },
  ];
  /** W4-2：Demo 内存 GC 计数（模拟 W4-3 `system.gc` 口径，绝不触碰真实文件）。 */
  prunedSnapshots = 0;
  prunedTrashDirs = 0;
  // ── Wave 6 · W6-6 多项目工作区 / Markdown 真源 / 已载入模型池 内存态 ──
  readonly projects = new Map<string, ProjectSummary>();
  activeProjectId = "calcite-demo";
  /** graphId → projectId；切换项目时图列表据此真实隔离。 */
  readonly graphOwners = new Map<string, string>();
  readonly contextDocs = new Map<string, { content: string; updatedAt: number }>();
  /** providerId → 显式已载入模型集合；无记录时回退 `provider.configured`。 */
  readonly loadedModelIds = new Map<string, Set<string>>();
  readonly diagnostics: Diagnostic[] = [
    { code: "W05", severity: "warning", message: "n_planner 的预制件版本落后（synced 1 < prefab 2）", nodeId: "n_planner" },
    { code: "W04", severity: "warning", message: "n_inspector 的 acceptance 数组中有空项", nodeId: "n_inspector" },
  ];
  // ── Wave 3 · model.* 内存态（Demo 只在内存保存 Key，绝不回传明文） ──
  readonly providers = new Map<string, ProviderSummary>();
  readonly providerModels = new Map<string, ModelCatalogItem[]>();
  /** Demo 内存里的明文 Key：仅用于判断 configured，任何 RPC 返回都只给 keyMask。 */
  readonly providerKeys = new Map<string, string>();
  modelDefaults: ModelDefaultsConfig = { schemaVersion: 1 };
  readonly networkAccounts = new DemoNetworkAccountsState();
  /** W3-3：每个 Run 的瞬时流事件（独立于持久化 runEvents）。 */
  readonly runEphemeral = new Map<string, TransportEvent[]>();
  // ── Wave 5 · W5-2 多轮助手内存持久化（threads / 流式订阅 / 进行中的轮次） ──
  readonly assistantThreads = new Map<string, AssistantThreadDetail>();
  readonly assistantSelectionImages = new Map<string, SelectionImagePayload>();
  readonly assistantListeners = new Map<string, Set<(event: AssistantStreamEvent) => void>>();
  readonly assistantTurns = new Map<string, { turnId: string; cancelled: boolean; timers: Set<ReturnType<typeof setTimeout>> }>();
  // ── Wave 7 · W7-6 Resource Mounter 内存态（虚拟挂载，绝不触碰真实磁盘） ──
  readonly mounts = new Map<string, MountEntry>();
  mountAddedSeq = 0;
  mediaImportSeq = 0;
  readonly mountVirtualFiles = new Map<string, Record<string, DemoMountNode>>();
  // ── Wave 22 · W22-7 真实化运行控制 / 图事件订阅 / 工具与 MCP 内存仓库 ──
  readonly runUpdatedAt = new Map<string, number>();
  readonly runListeners = new Map<
    string,
    Set<{ onEvent: (event: TransportEvent) => void; afterSeq: number; delivered: Set<number> }>
  >();
  readonly graphListeners = new Map<string, Set<(event: TransportEvent) => void>>();
  readonly graphSeqs = new Map<string, number>();
  mcpServers: McpServerConfig[] = [];
  /** G19：治理域 Demo 内存实现（独立文件，保持本文件只做传输与图仿真）。 */
  readonly governance = new DemoGovernance({
    listGraphIds: () => [...this.graphs.keys()],
    listBranchIds: (graphId) => (this.branches.get(graphId) ?? []).map((branch) => branch.id),
    activeBranchId: (graphId) => this.activeBranches.get(graphId) ?? this.branches.get(graphId)?.[0]?.id ?? "main",
    nodeUids: (graphId) => Object.keys(this.graphs.get(graphId)?.nodes ?? {}),
    makeError: (code, message, httpStatus, domainCode, data) =>
      new DemoRpcError(code, message, httpStatus, domainCode, data),
  });
  /** W28：全工作区触发器与定时任务 Demo 内存引擎。 */
  triggers!: DemoTriggersEngine;

  async rpc<T = unknown>(_method: string, _params: unknown = {}): Promise<T> {
    throw new DemoRpcError(-32601, "DemoDaemon.rpc must be overridden", 500, "NOT_IMPLEMENTED");
  }

  constructor() {
    const main = topologyMain();
    const fast = topologyFast();
    this.graphs.set(main.id, main);
    this.graphs.set(fast.id, fast);
    this.triggers = new DemoTriggersEngine({
      listGraphs: () => [...this.graphs.values()].map((g) => ({ graphId: g.id, name: g.name })),
      getTopology: (gid) => this.graphs.get(gid),
      updateCanvasTriggerNode: (gid, uid, patch) => {
        const topo = this.graphs.get(gid);
        const node = topo?.nodes[uid];
        if (!topo || !node) return;
        const prev = (node.overrides.trigger ?? { kind: "schedule", enabled: false }) as NonNullable<NodeConfig["trigger"]>;
        const nextTrigger = {
          ...prev,
          ...(typeof patch.enabled === "boolean" ? { enabled: patch.enabled } : {}),
          ...(patch.schedule ? { schedule: patch.schedule as NonNullable<NodeConfig["trigger"]>["schedule"] } : {}),
          ...(patch.fileWatch ? { fileWatch: patch.fileWatch as NonNullable<NodeConfig["trigger"]>["fileWatch"] } : {}),
          ...(patch.webhook ? { webhook: patch.webhook as NonNullable<NodeConfig["trigger"]>["webhook"] } : {}),
          ...(typeof patch.concurrencyPolicy === "string"
            ? { concurrencyPolicy: patch.concurrencyPolicy as NonNullable<NodeConfig["trigger"]>["concurrencyPolicy"] }
            : {}),
          ...(typeof patch.onFailure === "string"
            ? { onFailure: patch.onFailure as NonNullable<NodeConfig["trigger"]>["onFailure"] }
            : {}),
          ...(typeof patch.payloadTemplate === "string" ? { payloadTemplate: patch.payloadTemplate } : {}),
        };
        node.overrides = {
          ...node.overrides,
          ...(typeof patch.name === "string" && patch.name.trim() ? { label: patch.name.trim() } : {}),
          trigger: nextTrigger,
        };
        emitGraphEvent(this, gid, "graph_version_bumped", { graphId: gid, version: topo.version, minor: true, draft: true });
      },
      startGraphRun: async (gid) => this.rpc<{ runId: string }>("run.start", { graphId: gid, target: { mode: "full" } }),
      emitTriggersChanged: (tid) => {
        for (const gid of this.graphs.keys()) {
          emitGraphEvent(this, gid, "triggers_changed", { triggerId: tid, timestamp: Date.now() });
        }
      },
    });
    rememberVersion(this, main.id, main);
    rememberVersion(this, fast.id, fast);
    this.layouts.set(main.id, layout(main.id, {
      n_source: { x: 40, y: 220 },
      n_planner: { x: 320, y: 110 },
      n_engineer: { x: 600, y: 220 },
      n_inspector: { x: 880, y: 110 },
      n_sink: { x: 1160, y: 220 },
    }));
    this.layouts.set(fast.id, layout(fast.id, {
      n_source: { x: 40, y: 220 },
      n_engineer: { x: 320, y: 200 },
      n_inspector: { x: 600, y: 220 },
      n_sink: { x: 880, y: 220 },
    }));
    this.versions.set(main.id, [
      { version: 7, timestamp: now - 120000, message: "把 inspector 的验收标准冻结为 3 条" },
      { version: 6, timestamp: now - 600000, message: "palette 拖拽放置 + XOR 汇合" },
      { version: 5, timestamp: now - 1200000, message: "初版工程主线" },
    ]);
    this.versions.set(fast.id, [{ version: 3, timestamp: now - 300000, message: "快速原型线" }]);
    // Demo 中历史版本以当前拓扑为近似快照，保证「版本」页任意条目均可恢复。
    seedVersionHistory(this, main.id);
    seedVersionHistory(this, fast.id);
    // W6-6：第二个示例项目 my-web-app 拥有独立的图列表（切换项目即真实隔离）。
    const web = topologyFast();
    web.id = "web-landing";
    web.name = "营销落地页原型";
    web.description = "my-web-app 项目下的单工程师快速原型线。";
    web.profileTags = ["frontend", "prototype"];
    this.graphs.set(web.id, web);
    rememberVersion(this, web.id, web);
    this.versions.set(web.id, [{ version: web.version, timestamp: now - 240000, message: "营销落地页初版" }]);
    seedVersionHistory(this, web.id);
    this.layouts.set(web.id, layout(web.id, {
      n_source: { x: 40, y: 220 },
      n_engineer: { x: 320, y: 200 },
      n_inspector: { x: 600, y: 220 },
      n_sink: { x: 880, y: 220 },
    }));
    this.graphOwners.set(web.id, "my-web-app");
    this.staleness.set(web.id, {
      n_source: { nodeUid: "n_source", status: "fresh", latestEntry: 1, reasons: [] },
      n_engineer: { nodeUid: "n_engineer", status: "empty", reasons: [] },
      n_inspector: { nodeUid: "n_inspector", status: "empty", reasons: [] },
      n_sink: { nodeUid: "n_sink", status: "empty", reasons: [] },
    });
    this.slotEntries.set(web.id, {});
    this.branches.set(web.id, [{ id: "main", name: "主线", createdAt: now - 86400000 }]);
    this.activeBranches.set(web.id, "main");
    this.blackboards.set(web.id, { spec: { value: "营销站只需快速可预览。", version: 1 } });
    this.graphOwners.set(main.id, "calcite-demo");
    this.graphOwners.set(fast.id, "calcite-demo");
    seedProjects(this);
    this.staleness.set(main.id, mainStaleness());
    this.staleness.set(fast.id, {
      n_source: { nodeUid: "n_source", status: "fresh", latestEntry: 1, reasons: [] },
      n_engineer: { nodeUid: "n_engineer", status: "fresh", latestEntry: 1, reasons: [] },
      n_inspector: { nodeUid: "n_inspector", status: "empty", reasons: [] },
      n_sink: { nodeUid: "n_sink", status: "empty", reasons: [] },
    });
    const slotMeta: Record<string, SlotMeta> = {};
    const entries: Record<string, SlotEntry[]> = {};
    for (const uid of Object.keys(main.nodes)) {
      const list = entriesFor(uid);
      entries[uid] = list;
      slotMeta[uid] = { nodeUid: uid, entryCount: list.length, ...(list.length ? { latestEntry: list[list.length - 1]!.entry } : {}) };
    }
    slotMeta.n_engineer = { ...slotMeta.n_engineer! };
    this.pins.set("n_engineer", { pinned: true, pinnedAt: now - 45000, sourceEntry: 3, note: "人工确认边界用例" });
    this.slotEntries.set(main.id, entries);
    const mainBranches: Branch[] = [
      { id: "main", name: "主线", createdAt: now - 86400000, description: "默认交付分支" },
      { id: "br-try-opus", name: "试跑 · Opus", parentBranchId: "main", forkedAtNodeUid: "n_engineer", forkedAtEntry: 2, createdAt: now - 3600000, description: "换模型 A/B 对比" },
    ];
    this.branches.set(main.id, mainBranches);
    this.branches.set(fast.id, [{ id: "main", name: "主线", createdAt: now - 86400000 }]);
    this.activeBranches.set(main.id, "main");
    this.activeBranches.set(fast.id, "main");
    this.blackboards.set(main.id, {
      spec: { value: "端口校验必须拒绝 0、65536、负数与非数字，并保持错误信息可定位。", version: 4, updatedBy: "n_planner", updatedAt: now - 50000 },
      rules: { value: "TypeScript strict；所有公开函数必须有测试；禁止 any。", version: 2, updatedBy: "user", updatedAt: now - 90000 },
      issues: { value: [{ id: "ISS-3", title: "IPv6 边界未覆盖", status: "open" }], version: 1, updatedBy: "n_engineer", updatedAt: now - 30000 },
    });
    this.blackboards.set(fast.id, { spec: { value: "能跑通即可。", version: 1 } });
    const run = makeRunView(this, "run-demo-1203", main.id, "waiting");
    this.runs.set(run.runId, run);
    this.runUpdatedAt.set(run.runId, now);
    this.runEvents.set(run.runId, makeEvents(this, run, "waiting"));
    this.runEphemeral.set(run.runId, makeEphemeral(this, run));
    this.gates.push({
      id: "gate-1",
      graphId: main.id,
      runId: run.runId,
      branchId: "main",
      nodeUid: "n_engineer",
      prompt: "工程师请求放宽单测时间预算（当前 15 分钟，请求 25 分钟）。",
      currentPayload: "test timeout: 15m\nrequested: 25m\nreason: 新增 200 个边界用例",
      options: ["approve", "reject"],
      allowEditPayload: true,
      requestedAt: now - 20000,
      status: "pending",
    });
    seedModelProviders(this);
    seedMounts(this);
    seedMcpServers(this);
    seedAssistantThread(this, main.id);
    this.governance.seed();
  }

  /** W22-7：预置一个示例 MCP 服务器，打开工具与 MCP 仓库或节点 Inspector 立即可见。 */
}
