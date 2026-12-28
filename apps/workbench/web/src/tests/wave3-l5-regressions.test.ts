/**
 * Wave 3 · L5/L6-A 前端 & 产物闭环永久回归（真实生产模块导入 + 组件测试配套）。
 *
 * 所有 6 处 React 组件行为（ProviderMenu 过滤与展开、NewGraphModal 失败保活与校验、
 * NodeFocusStudio 仅根空白区点击关闭、RunLaunch Live 空目标）已迁至真实 happy-dom + RTL
 * 组件测试 `web/src/tests/components/ui-kit-and-modals.test.tsx`。
 * 本文件保留并强化对应的真实生产纯逻辑与配置契约导入（零本地拷贝假函数）：
 * 1) `filterLoadedModels` / `groupModelsByProvider`（真实 `wave3-ui-logic.ts`）；
 * 2) `pickArtifactEntry` / `snapshotPairOf`（真实 `api/transport.ts`）；
 * 3) `ServerTruthStore` 待审闸门计数（真实 `store/server-truth.ts`）；
 * 4) `dirtyGuardDecision` / `topologyOrder` / `adjacentNodeUid`（真实 `wave3-ui-logic.ts`）；
 * 5) `buildTemplate` n_sink 落盘产物 + `vite.config.ts` 代理完整。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildTemplate } from "../../../../daemon/src/templates.ts";
import { pickArtifactEntry, snapshotPairOf } from "../api/transport.ts";
import {
  adjacentNodeUid,
  dirtyGuardDecision,
  filterLoadedModels,
  groupModelsByProvider,
  topologyOrder,
} from "../components/wave3-ui-logic.ts";
import { ServerTruthStore } from "../store/server-truth.ts";
import type { GateRequest, ModelCatalogItem } from "../types.ts";

test("修复 1（真实逻辑）：filterLoadedModels / groupModelsByProvider 严格只保留已配置且已载入模型", () => {
  const models: Array<ModelCatalogItem & { loaded?: boolean }> = [
    {
      id: "claude-sonnet-4",
      name: "Claude Sonnet 4",
      providerId: "anthropic",
      configured: true,
      loaded: true,
      contextWindow: 200_000,
      maxTokens: 16_384,
      reasoning: true,
    },
    {
      id: "deepseek-chat",
      name: "DeepSeek Chat",
      providerId: "deepseek",
      configured: false,
      loaded: true,
      contextWindow: 128_000,
      maxTokens: 8_192,
      reasoning: false,
    },
    {
      id: "gpt-4o-mini",
      name: "GPT-4o mini",
      providerId: "openai",
      configured: true,
      loaded: false,
      contextWindow: 128_000,
      maxTokens: 16_384,
      reasoning: false,
    },
  ];
  const loaded = filterLoadedModels(models);
  assert.deepEqual(loaded.map((m) => m.id), ["claude-sonnet-4"]);
  const grouped = groupModelsByProvider(loaded, { anthropic: "Anthropic" });
  assert.equal(grouped.length, 1);
  assert.equal(grouped[0]?.providerName, "Anthropic");
  assert.equal(grouped[0]?.configured, true);
});

test("修复 2（真实逻辑）：pickArtifactEntry 与 snapshotPairOf 优先匹配显式产物引用，缺快照回退 null", () => {
  const entries = [
    {
      entry: 1,
      output: { content: "initial draft" },
      workspaceSnapAfter: "after-only",
    },
    {
      entry: 2,
      output: { content: "delivered report" },
      workspaceSnapBefore: "before-eng",
      workspaceSnapAfter: "after-eng",
      artifactRefs: [{ path: "artifacts/delivery.md", producerNodeUid: "n_engineer" }],
    },
  ];
  const picked = pickArtifactEntry(entries, "artifacts/delivery.md");
  assert.equal(picked?.entry, 2);
  assert.deepEqual(snapshotPairOf(picked), { snapRefA: "before-eng", snapRefB: "after-eng" });

  // 缺失 before 快照时返回 null（UI 展示空态提示而非报错）
  assert.equal(snapshotPairOf(entries[0]), null);
  assert.equal(snapshotPairOf(null), null);
});

test("修复 3 & 4（真实 Store）：ServerTruthStore.pendingGates 准确反映待审闸门计数", () => {
  const store = new ServerTruthStore();
  assert.equal(store.getSnapshot().pendingGates.length, 0);

  const gateA: GateRequest = {
    id: "g1",
    runId: "r1",
    graphId: "graph-1",
    branchId: "main",
    nodeUid: "n_gate",
    prompt: "确认发布？",
    currentPayload: "payload-a",
    allowEditPayload: true,
    requestedAt: 1,
  };
  const gateB: GateRequest = {
    id: "g2",
    runId: "r1",
    graphId: "graph-1",
    branchId: "main",
    nodeUid: "n_gate_2",
    prompt: "二次确认？",
    currentPayload: "payload-b",
    allowEditPayload: false,
    requestedAt: 2,
  };
  store.batchRunSync({ pendingGates: [gateA, gateB] });
  assert.equal(store.getSnapshot().pendingGates.length, 2);

  store.batchRunSync({ pendingGates: [] });
  assert.equal(store.getSnapshot().pendingGates.length, 0);
});

test("修复 5（真实逻辑）：NodeFocusStudio 拓扑导航与脏草稿关闭守卫", () => {
  const order = topologyOrder({
    nodes: {
      n_src: { uid: "n_src", primitive: "source", lifecycle: "active", execMode: "active", overrides: {} },
      n_eng: { uid: "n_eng", primitive: "worker", lifecycle: "active", execMode: "active", overrides: {} },
      n_sink: { uid: "n_sink", primitive: "sink", lifecycle: "active", execMode: "active", overrides: {} },
    },
    edges: {
      e1: { id: "e1", from: "n_src", to: "n_eng", kind: "required", enabled: true },
      e2: { id: "e2", from: "n_eng", to: "n_sink", kind: "required", enabled: true },
    },
  });
  assert.deepEqual(order, ["n_src", "n_eng", "n_sink"]);
  assert.equal(adjacentNodeUid(order, "n_eng", -1), "n_src");
  assert.equal(adjacentNodeUid(order, "n_eng", 1), "n_sink");
  assert.equal(adjacentNodeUid(order, "n_src", -1), null);

  assert.equal(dirtyGuardDecision("close", false), "proceed");
  assert.equal(dirtyGuardDecision("close", true), "confirm");
  assert.equal(dirtyGuardDecision("navigate", true), "confirm");
});

test("修复 6（组件测试挂钩）：真实 RTL 组件测试套件覆盖 ProviderMenu / NewGraphModal / NodeFocusStudio / RunLaunch", () => {
  const rtlSuitePath = fileURLToPath(new URL("./components/ui-kit-and-modals.test.tsx", import.meta.url));
  assert.equal(existsSync(rtlSuitePath), true, "必须存在真实 DOM 组件测试 ui-kit-and-modals.test.tsx");
  const rtlSource = readFileSync(rtlSuitePath, "utf8");
  for (const symbol of ["ProviderMenu", "NewGraphModal", "NodeFocusStudio", "RunLaunch"]) {
    assert.ok(rtlSource.includes(symbol), `ui-kit-and-modals.test.tsx 必须测试真实组件 ${symbol}`);
  }
});

test("修复 7：templates n_sink 落盘产物 + vite 代理完整", () => {
  for (const template of ["multi_loop_dev", "parallel_review"] as const) {
    const built = buildTemplate(template, "g-tpl", "模板");
    assert.ok(built, `模板 ${template} 应可构建`);
    const sink = built!.topology.nodes["n_sink"];
    assert.ok(sink, "应含 n_sink");
    assert.equal(
      (sink.overrides as { sink?: { outputPath?: string } }).sink?.outputPath,
      "artifacts/delivery.md",
      `${template} 的 n_sink 必须落盘 artifacts/delivery.md`,
    );
  }

  const vitePath = fileURLToPath(new URL("../../../vite.config.ts", import.meta.url));
  const vite = readFileSync(vitePath, "utf8");
  for (const route of ["/rpc", "/sse-ticket", "/events/stream", "/health"]) {
    assert.ok(vite.includes(route), `vite 代理缺少 ${route}`);
  }
});
