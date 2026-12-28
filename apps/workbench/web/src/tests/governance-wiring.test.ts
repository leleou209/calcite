/**
 * G22 · 工作台治理接线的最小逻辑测试。
 *
 * 覆盖：
 * - 画布根图/分支 → 治理域；
 * - governance_changed 的按域丢弃、重复序号丢弃、序号跳跃 resync、正常刷新；
 * - 治理面板与 AI 助手右侧停靠互斥；
 * - 治理叠加层只在根图显示。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  readAssistantUnitSources,
  readWorkbenchDirSources,
  readWorkbenchShellSources,
} from "./support/read-sources.ts";
import { subscribeSseStream, type DaemonStreamContext } from "../api/client/streams.ts";
import type { EventSourceLike } from "../api/client/types.ts";
import type { TransportEvent } from "../api/transport.ts";
import type { Governance } from "@calcite/contract";
import type { Topology } from "../types.ts";
import { ServerTruthStore } from "../store/server-truth.ts";
import { buildFlowGraph, quickbarActionsForNode } from "../lib/flow-graph.ts";
import {
  createGovernanceEventCursor,
  governanceDomainForCanvas,
  governanceOverlayVisible,
  reduceGovernanceChangedEvent,
  shouldRenderBuiltCommanderScopes,
  summarizeGovernanceViewToLiveSnapshot,
  toggleAssistantDock,
  toggleGovernanceDock,
} from "../lib/governance-wiring.ts";

const domain = { rootGraphId: "g-main", branchId: "main" };

test("画布根图 + 活跃分支换算为治理域；缺图返回 null", () => {
  assert.deepEqual(governanceDomainForCanvas("g-main", "feature"), {
    rootGraphId: "g-main",
    branchId: "feature",
  });
  assert.deepEqual(governanceDomainForCanvas("  g-main  ", "  "), {
    rootGraphId: "g-main",
    branchId: "main",
  });
  assert.equal(governanceDomainForCanvas(null, "main"), null);
  assert.equal(governanceDomainForCanvas("", "main"), null);
});

test("governance_changed：同域递增刷新，旧域与重复序号丢弃，跳跃要求全量核对", () => {
  let cursor = createGovernanceEventCursor(domain);

  const first = reduceGovernanceChangedEvent(cursor, domain, {
    ...domain,
    seq: 1,
    orderId: "root",
    revision: 1,
  });
  assert.equal(first.action, "refresh");
  assert.deepEqual(first.cursor, { domain, seq: 1 });
  cursor = first.cursor;

  const duplicate = reduceGovernanceChangedEvent(cursor, domain, { ...domain, seq: 1 });
  assert.equal(duplicate.action, "drop_duplicate");
  assert.deepEqual(duplicate.cursor, cursor);

  const foreign = reduceGovernanceChangedEvent(cursor, domain, {
    rootGraphId: "other",
    branchId: "main",
    seq: 9,
  });
  assert.equal(foreign.action, "drop_domain");
  assert.deepEqual(foreign.cursor, cursor);

  const next = reduceGovernanceChangedEvent(cursor, domain, { ...domain, seq: 2 });
  assert.equal(next.action, "refresh");
  assert.deepEqual(next.cursor, { domain, seq: 2 });

  const gap = reduceGovernanceChangedEvent(next.cursor, domain, { ...domain, seq: 5 });
  assert.equal(gap.action, "resync");
  assert.deepEqual(gap.cursor, { domain, seq: 5 });

  // 未打开任何图：一律丢弃，绝不污染面板。
  const noDomain = reduceGovernanceChangedEvent(cursor, null, { ...domain, seq: 3 });
  assert.equal(noDomain.action, "drop_domain");
});

test("右侧停靠互斥：打开治理收起助手，打开助手收起治理", () => {
  const assistant = toggleAssistantDock({ assistantOpen: false, governanceOpen: true });
  assert.deepEqual(assistant, { assistantOpen: true, governanceOpen: false });

  const governance = toggleGovernanceDock({ assistantOpen: true, governanceOpen: false });
  assert.deepEqual(governance, { assistantOpen: false, governanceOpen: true });

  // 关闭自身不改变另一侧状态。
  assert.deepEqual(
    toggleGovernanceDock({ assistantOpen: false, governanceOpen: true }),
    { assistantOpen: false, governanceOpen: false },
  );
  assert.deepEqual(
    toggleAssistantDock({ assistantOpen: true, governanceOpen: false }),
    { assistantOpen: false, governanceOpen: false },
  );
});

test("治理叠加层只在根图显示：室内下钻或面板收起时不画管理线", () => {
  assert.equal(governanceOverlayVisible({ panelOpen: true, chamberPath: [] }), true);
  assert.equal(governanceOverlayVisible({ panelOpen: true, chamberPath: ["chip-1"] }), false);
  assert.equal(governanceOverlayVisible({ panelOpen: false, chamberPath: [] }), false);
});

test("静态接线：面板开单绑定真实会话，App 传入当前 threadId 与停靠入口", () => {
  const panel = [
    readFileSync(fileURLToPath(new URL("../components/GovernancePanel.tsx", import.meta.url)), "utf8"),
    readWorkbenchDirSources("features/governance/panel", [".ts", ".tsx"]),
  ].join("\n");
  assert.doesNotMatch(panel, /thread-demo-1/, "治理面板不得保留 demo 会话默认值");
  assert.match(panel, /activeThreadId/);
  assert.match(panel, /!startThreadId\.trim\(\)/, "没有真实会话时必须拒绝开单");
  assert.match(panel, /onOpenAssistant/);

  const app = readWorkbenchShellSources();
  assert.match(app, /assistantThreadId/);
  assert.match(app, /activeThreadId=\{(?:props\.)?assistantThreadId\}/);
  assert.match(app, /<GovernancePanel/);
  assert.match(app, /governanceRefreshSignal/);
  assert.match(app, /type === "governance_changed"/);

  const drawer = readAssistantUnitSources();
  assert.match(drawer, /onThreadChange/);
});

test("静态接线：FlowCanvas 在 ReactFlow 内渲染只读 GovernanceOverlay", () => {
  const canvas = readFileSync(fileURLToPath(new URL("../components/FlowCanvas.tsx", import.meta.url)), "utf8");
  const minimapAndStats = readFileSync(
    fileURLToPath(new URL("../units/canvas/view/CanvasMinimapAndStats.tsx", import.meta.url)),
    "utf8",
  );
  const flowStart = canvas.indexOf("<ReactFlow");
  const flowEnd = canvas.indexOf("</ReactFlow>");
  const overlayHost = canvas.indexOf("<CanvasMinimapAndStats");
  assert.ok(flowStart > 0 && flowEnd > flowStart, "未找到 ReactFlow 边界");
  assert.ok(overlayHost > flowStart && overlayHost < flowEnd,
    "CanvasMinimapAndStats（承载 GovernanceOverlay）必须在 ReactFlow 内才能使用 useViewport");
  assert.match(minimapAndStats, /<GovernanceOverlay/);
  assert.match(minimapAndStats, /governanceOverlay \?/);
});

class MockEventSource implements EventSourceLike {
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  readonly url: string;
  constructor(url: string) {
    this.url = url;
  }
  close(): void {
    this.closed = true;
  }
}

test("Wave SW-1：Web SSE kind='graph' 放行 seq=0 的 governance_changed 且正序号仍单调去重", async () => {
  const sources: MockEventSource[] = [];
  const ctx: DaemonStreamContext = {
    baseUrl: "http://127.0.0.1:19420",
    token: "tok",
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => "" }),
    eventSourceFactory: (url) => {
      const es = new MockEventSource(url);
      sources.push(es);
      return es;
    },
    backoffMs: [10],
    restarts: new Set(),
    sseTicket: async () => "tk-graph",
  };

  const graphEvents: TransportEvent[] = [];
  const graphSub = subscribeSseStream(ctx, "graph", "g-main", (ev) => graphEvents.push(ev), { afterSeq: 0 });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(sources.length, 1);

  const graphEs = sources[0]!;
  graphEs.onmessage?.({
    data: JSON.stringify({
      seq: 0,
      type: "governance_changed",
      data: { rootGraphId: "g-main", branchId: "main", seq: 1 },
    }),
  });
  graphEs.onmessage?.({ data: JSON.stringify({ seq: 3, type: "graph_version_bumped" }) });
  graphEs.onmessage?.({ data: JSON.stringify({ seq: 3, type: "graph_version_bumped" }) });
  graphEs.onmessage?.({ data: JSON.stringify({ seq: 2, type: "graph_version_bumped" }) });
  graphEs.onmessage?.({
    data: JSON.stringify({
      seq: 0,
      type: "governance_changed",
      data: { rootGraphId: "g-main", branchId: "main", seq: 2 },
    }),
  });
  graphSub.close();

  assert.deepEqual(
    graphEvents.map((ev) => [ev.seq, ev.type]),
    [
      [0, "governance_changed"],
      [3, "graph_version_bumped"],
      [0, "governance_changed"],
    ],
    "graph 通道必须放行所有 seq=0 广播事件，同时对正序号事件保持单调去重",
  );

  // run 通道继续严格要求 seq > lastSeq
  const runEvents: TransportEvent[] = [];
  const runSub = subscribeSseStream(ctx, "run", "run-1", (ev) => runEvents.push(ev), { afterSeq: 0 });
  await Promise.resolve();
  await Promise.resolve();
  const runEs = sources[1]!;
  runEs.onmessage?.({ data: JSON.stringify({ seq: 0, type: "node_started" }) });
  runEs.onmessage?.({ data: JSON.stringify({ seq: 1, type: "node_started" }) });
  runEs.onmessage?.({ data: JSON.stringify({ seq: 1, type: "node_started" }) });
  runSub.close();
  assert.deepEqual(
    runEvents.map((ev) => ev.seq),
    [1],
    "run 通道仍应丢弃 seq<=lastSeq 的事件",
  );
});

test("Wave SW-1 静态接线：默认开单能力含 builtin:commander，且 App → WorkbenchRightDock → GovernancePanel 完整贯通 onLocateNode 与 delegationAuditByOrder", () => {
  const drafts = readFileSync(
    fileURLToPath(new URL("../features/governance/panel/useGovernancePanelDrafts.ts", import.meta.url)),
    "utf8",
  );
  assert.match(
    drafts,
    /startAllowedPrefabs[\s\S]{0,120}builtin:commander,\s*builtin:engineer,\s*builtin:inspector,\s*builtin:reader/,
    "OrderStartForm 默认允许能力必须包含 builtin:commander 与 builtin:reader",
  );

  const appSrc = readFileSync(fileURLToPath(new URL("../App.tsx", import.meta.url)), "utf8");
  const dockSrc = readFileSync(fileURLToPath(new URL("../shell/WorkbenchRightDock.tsx", import.meta.url)), "utf8");
  const panelSrc = readFileSync(fileURLToPath(new URL("../components/GovernancePanel.tsx", import.meta.url)), "utf8");

  assert.match(
    appSrc,
    /<WorkbenchRightDock[\s\S]*onLocateNode=\{\(nodeUid\)\s*=>\s*\{\s*if\s*\(server\.activeGraphId\)\s*tabs\.openGraphInTab\(server\.activeGraphId\);\s*interaction\.selectNode\(nodeUid\);\s*\}\}/,
    "App.tsx 必须向 WorkbenchRightDock 传入 onLocateNode",
  );
  assert.match(dockSrc, /onLocateNode\?:\s*\(nodeUid:\s*string\)\s*=>\s*void/);
  assert.match(dockSrc, /<GovernancePanel[\s\S]*onLocateNode=\{props\.onLocateNode\}/);
  assert.match(panelSrc, /delegationAuditByOrder\s*\?\?\s*viewDelegationAuditByOrder/);
  assert.match(panelSrc, /onLocateNode\?\.\(/);
});

test("Wave SW-3：serverTruth.applyGovernanceStreamEvent 实时更新 liveCommanderStates 且切图/切分支自动清空", () => {
  const store = new ServerTruthStore();
  store.setActiveGraph("g-main");
  store.setActiveBranch("main");

  // 1. 回合开始 → working
  store.applyGovernanceStreamEvent({
    type: "governance_turn_started",
    timestamp: 1000,
    data: {
      rootGraphId: "g-main",
      branchId: "main",
      orderId: "ord-1",
      actor: { rootGraphId: "g-main", branchId: "main", chamberPath: [], nodeUid: "n_cmd_1", kind: "commander", incarnation: "inc-1" },
      at: 1000,
    },
  });
  let live = store.getSnapshot().liveCommanderStates["n_cmd_1"];
  assert.equal(live?.orderId, "ord-1");
  assert.equal(live?.status, "working");
  assert.equal(live?.activeTool, undefined);
  assert.equal(store.getSnapshot().governanceActiveCount, 1);

  // 2. 调用 updatePlan → planning + activeTool；流式增量保持 planning
  store.applyGovernanceStreamEvent({
    type: "governance_tool_call",
    data: {
      rootGraphId: "g-main",
      branchId: "main",
      orderId: "ord-1",
      actor: { kind: "commander", nodeUid: "n_cmd_1" },
      phase: "start",
      toolName: "updatePlan",
      at: 1100,
    },
  });
  live = store.getSnapshot().liveCommanderStates["n_cmd_1"];
  assert.equal(live?.status, "planning");
  assert.equal(live?.activeTool, "updatePlan");

  store.applyGovernanceStreamEvent({
    type: "governance_turn_delta",
    data: {
      rootGraphId: "g-main",
      branchId: "main",
      orderId: "ord-1",
      actor: { kind: "commander", nodeUid: "n_cmd_1" },
      delta: "step plan",
      at: 1150,
    },
  });
  assert.equal(store.getSnapshot().liveCommanderStates["n_cmd_1"]?.status, "planning");
  assert.equal(store.getSnapshot().liveCommanderStates["n_cmd_1"]?.activeTool, "updatePlan");

  // 3. 调用 runStep → working + activeTool；结束后清空 activeTool
  store.applyGovernanceStreamEvent({
    type: "governance_tool_call",
    data: {
      rootGraphId: "g-main",
      branchId: "main",
      orderId: "ord-1",
      actor: { kind: "commander", nodeUid: "n_cmd_1" },
      phase: "start",
      toolName: "runStep",
      at: 1200,
    },
  });
  live = store.getSnapshot().liveCommanderStates["n_cmd_1"];
  assert.equal(live?.status, "working");
  assert.equal(live?.activeTool, "runStep");

  store.applyGovernanceStreamEvent({
    type: "governance_tool_call",
    data: {
      rootGraphId: "g-main",
      branchId: "main",
      orderId: "ord-1",
      actor: { kind: "commander", nodeUid: "n_cmd_1" },
      phase: "end",
      toolName: "runStep",
      at: 1300,
    },
  });
  assert.equal(store.getSnapshot().liveCommanderStates["n_cmd_1"]?.activeTool, undefined);

  // 4. 外域事件不得污染当前图状态
  store.applyGovernanceStreamEvent({
    type: "governance_turn_started",
    data: {
      rootGraphId: "g-other",
      branchId: "main",
      orderId: "ord-foreign",
      actor: { kind: "commander", nodeUid: "n_cmd_foreign" },
      at: 1350,
    },
  });
  assert.equal(store.getSnapshot().liveCommanderStates["n_cmd_foreign"], undefined);

  // 5. 回合结束 → awaiting_review / blocked
  store.applyGovernanceStreamEvent({
    type: "governance_turn_finished",
    data: {
      rootGraphId: "g-main",
      branchId: "main",
      orderId: "ord-1",
      actor: { kind: "commander", nodeUid: "n_cmd_1" },
      outcome: "reported",
      at: 1400,
    },
  });
  assert.equal(store.getSnapshot().liveCommanderStates["n_cmd_1"]?.status, "awaiting_review");
  assert.equal(store.getSnapshot().liveCommanderStates["n_cmd_1"]?.pendingReview, true);

  // 6. 切图后干净清零
  store.setActiveGraph("g-second");
  assert.equal(store.getSnapshot().governancePendingCount, 0);
  assert.equal(store.getSnapshot().governanceActiveCount, 0);
  assert.deepEqual(store.getSnapshot().liveCommanderStates, {});
});

test("Wave SW-3：summarizeGovernanceViewToLiveSnapshot 精确投影待审/请示计数与步骤进度", () => {
  const report: Governance.Report = {
    id: "rep-1",
    orderId: "ord-review",
    attempt: 1,
    seq: 1,
    basedOnRevision: 2,
    final: true,
    summary: "done",
    proofs: [],
  };
  const baseLimits: Governance.Limits = {
    costMicros: 1_000_000,
    maxNodes: 4,
    maxDepth: 2,
    parallelism: 2,
    maxAttempts: 2,
    maxIdleTurns: 3,
  };
  const view: Governance.View = {
    rootGraphId: "g-main",
    branchId: "main",
    seq: 4,
    orders: [
      {
        id: "ord-work",
        issuer: { rootGraphId: "g-main", branchId: "main", kind: "assistant", threadId: "t1" },
        assignee: { rootGraphId: "g-main", branchId: "main", chamberPath: [], nodeUid: "n_c1", kind: "commander", incarnation: "i1" },
        attempt: 1,
        revision: 3,
        mode: "bounded",
        policyRevision: 1,
        objective: "Build",
        criteria: [{ id: "c1", text: "ok" }],
        limits: baseLimits,
        status: "running",
      },
      {
        id: "ord-review",
        issuer: { rootGraphId: "g-main", branchId: "main", kind: "assistant", threadId: "t1" },
        assignee: { rootGraphId: "g-main", branchId: "main", chamberPath: [], nodeUid: "n_c2", kind: "commander", incarnation: "i2" },
        attempt: 1,
        revision: 2,
        mode: "bounded",
        policyRevision: 1,
        objective: "Review",
        criteria: [{ id: "c1", text: "ok" }],
        limits: baseLimits,
        activeReportId: "rep-1",
        status: "awaiting_review",
      },
    ],
    goalsByOrder: {},
    stepsByOrder: {
      "ord-work": [
        { id: "s1", goalId: "g1", needs: [], expected: "a", assignee: { rootGraphId: "g-main", branchId: "main", chamberPath: [], nodeUid: "w1", kind: "worker", incarnation: "iw1" }, status: "accepted" },
        { id: "s2", goalId: "g1", needs: [], expected: "b", assignee: { rootGraphId: "g-main", branchId: "main", chamberPath: [], nodeUid: "w2", kind: "worker", incarnation: "iw2" }, status: "accepted" },
        { id: "s3", goalId: "g1", needs: [], expected: "c", assignee: { rootGraphId: "g-main", branchId: "main", chamberPath: [], nodeUid: "w3", kind: "worker", incarnation: "iw3" }, status: "running" },
        { id: "s4", goalId: "g1", needs: [], expected: "d", assignee: { rootGraphId: "g-main", branchId: "main", chamberPath: [], nodeUid: "w4", kind: "worker", incarnation: "iw4" }, status: "pending" },
      ],
    },
    pending: [{ orderId: "ord-review", report }],
    members: [],
    requests: [
      {
        id: "req-1",
        orderId: "ord-work",
        attempt: 1,
        revision: 1,
        requester: { rootGraphId: "g-main", branchId: "main", chamberPath: [], nodeUid: "n_c1", kind: "commander", incarnation: "i1" },
        recipient: "user",
        digest: "sha256:r1",
        state: "pending",
        input: { kind: "support", reason: "confirm", question: "proceed?" },
      },
    ],
    balances: [],
    policies: {},
    previews: {},
  };

  const snap = summarizeGovernanceViewToLiveSnapshot(view, {
    n_c1: { orderId: "ord-work", status: "working", activeTool: "runStep", updatedAt: 5000 },
  }, 5500);
  assert.equal(snap.governancePendingCount, 2, "1 条待验收 + 1 条待用户拍板请示 = 2");
  assert.equal(snap.governanceActiveCount, 2);
  assert.equal(snap.liveCommanderStates["n_c1"]?.status, "working");
  assert.equal(snap.liveCommanderStates["n_c1"]?.progressLabel, "2/4");
  assert.equal(snap.liveCommanderStates["n_c1"]?.activeTool, "runStep");
  assert.equal(snap.liveCommanderStates["n_c2"]?.status, "awaiting_review");
  assert.equal(snap.liveCommanderStates["n_c2"]?.pendingReview, true);
});

test("Wave SW-3：buildFlowGraph 用 liveCommanderStates 覆写静息指挥官状态并透传进度/活跃工具，且保持缺省兼容", () => {
  const topology: Topology = {
    schemaVersion: 2,
    id: "g-live",
    name: "实时治理图",
    profileTags: [],
    version: 1,
    maxLoopCount: 3,
    blackboard: {},
    nodes: {
      c1: {
        uid: "c1",
        primitive: "worker",
        lifecycle: "active",
        execMode: "active",
        overrides: {
          label: "主指挥官",
          authority: { role: "commander", commanderId: "C-01", level: 1, color: "#7C3AED", supervision: "scope", skills: [] },
          commander: { status: "idle" },
        },
      },
      c2: {
        uid: "c2",
        primitive: "worker",
        lifecycle: "active",
        execMode: "active",
        overrides: {
          label: "验收指挥官",
          authority: { role: "commander", commanderId: "C-02", level: 1, color: "#0EA5E9", supervision: "scope", skills: [] },
          commander: { status: "idle" },
        },
      },
    },
    edges: {},
  };

  // 缺省 liveCommanderStates：保持静态 idle，100% 向后兼容
  const staticBuilt = buildFlowGraph({ topology });
  assert.equal(staticBuilt.nodes.find((n) => n.id === "c1")?.data.commanderStatus, "idle");
  assert.equal(staticBuilt.nodes.find((n) => n.id === "c1")?.data.liveProgressLabel, undefined);

  // 传入 liveCommanderStates：实时覆写状态与进度/工具/待审标记
  const liveBuilt = buildFlowGraph({
    topology,
    liveCommanderStates: {
      c1: { orderId: "o1", status: "working", activeTool: "runStep", progressLabel: "2/4", updatedAt: 1000 },
      c2: { orderId: "o2", status: "awaiting_review", progressLabel: "4/4", pendingReview: true, updatedAt: 1000 },
    },
  });
  const n1 = liveBuilt.nodes.find((n) => n.id === "c1")!;
  const n2 = liveBuilt.nodes.find((n) => n.id === "c2")!;
  assert.equal(n1.data.commanderStatus, "working");
  assert.equal(n1.data.liveProgressLabel, "2/4");
  assert.equal(n1.data.liveActiveTool, "runStep");
  assert.equal(n2.data.commanderStatus, "awaiting_review");
  assert.equal(n2.data.liveProgressLabel, "4/4");
  assert.equal(n2.data.livePendingReview, true);

  // 指挥官快捷条：开启 hasMissionRoom 时包含「作战室」，未开启保持向后兼容
  const withMissionRoom = quickbarActionsForNode({
    primitive: "worker",
    shape: "circle",
    nodeClass: "agent",
    authorityRole: "commander",
    hasMissionRoom: true,
  });
  assert.ok(withMissionRoom.some((a) => a.id === "mission_room" && a.label === "作战室"));
});

test("Wave SW-3：治理叠加层在存在活跃治理任务时保持可见，并在 CanvasMinimapAndStats 中去重 built.scopes 包络", () => {
  // 活跃任务显隐 + 向后兼容
  assert.equal(governanceOverlayVisible({ panelOpen: false, chamberPath: [] }), false);
  assert.equal(
    governanceOverlayVisible({ panelOpen: false, chamberPath: [], hasActiveGovernanceOrders: true }),
    true,
  );
  assert.equal(
    governanceOverlayVisible({ panelOpen: false, chamberPath: ["sub-1"], hasActiveGovernanceOrders: true }),
    false,
  );
  assert.equal(shouldRenderBuiltCommanderScopes(true), false, "GovernanceOverlay 激活时必须抑制 built.scopes 重复包络");
  assert.equal(shouldRenderBuiltCommanderScopes(false), true);
  assert.equal(shouldRenderBuiltCommanderScopes(undefined), true);

  // 静态接线验证：去重包络 + 顶栏/滑块徽章 + 瞬时流事件监听 + reduced-motion
  const minimapSrc = readFileSync(
    fileURLToPath(new URL("../units/canvas/view/CanvasMinimapAndStats.tsx", import.meta.url)),
    "utf8",
  );
  assert.match(minimapSrc, /shouldRenderBuiltCommanderScopes\(props\.governanceOverlay\)/);
  assert.match(minimapSrc, /liveCommanderStates=\{props\.server\.liveCommanderStates\}/);

  const shellSrc = readFileSync(fileURLToPath(new URL("../components/Shell.tsx", import.meta.url)), "utf8");
  assert.match(shellSrc, /data-testid="topbar-gov-pending-dot"/);

  const sliderSrc = readFileSync(
    fileURLToPath(new URL("../components/RightDockModeSlider.tsx", import.meta.url)),
    "utf8",
  );
  assert.match(sliderSrc, /data-testid="dock-gov-pending-badge"/);

  const syncSrc = readFileSync(fileURLToPath(new URL("../shell/useDaemonSync.ts", import.meta.url)), "utf8");
  assert.match(syncSrc, /onEphemeralEvent:/);
  assert.match(syncSrc, /applyGovernanceStreamEvent/);
  assert.match(syncSrc, /governance\.view/);

  const cssSrc = readFileSync(
    fileURLToPath(new URL("../styles/03-shell-and-navigation.css", import.meta.url)),
    "utf8",
  );
  assert.match(cssSrc, /\.topbar-gov-pending-dot/);
  assert.match(cssSrc, /\.dock-gov-pending-badge/);
  assert.match(cssSrc, /@media \(prefers-reduced-motion: reduce\)/);
});
