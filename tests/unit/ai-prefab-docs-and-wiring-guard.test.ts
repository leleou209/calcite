/**
 * Track 1 单元测试：AI 规范预制件文档（人机共享手册）+ 内核纯布线双向镜像守卫。
 *
 * 覆盖：
 * 1. 全部 59 个内置预制件均携带已冻结的英文 canonical（nameEn / descriptionEn / usageHintEn），
 *    且 4 个纯布线预制件具备清晰的描述与端口说明；
 * 2. compactPrefab 严守 240B 预算、优先英文 canonical、自定义 ws:* 回落用户全文并标记非 node 的 assetKind；
 * 3. list_prefabs({ prefabId }) 返回完整不截断人机共享手册（ports / exposedControls / defaults / pack / ws:* 全文），
 *    list_prefabs 目录模式支持 wiring 与英文检索并附带端口摘要，白名单数量严格不变；
 * 4. GraphEditor 自动补齐/修复布线 ports、relay_in → relay_out 自动正向镜像、relay_out 创建/更新时自动反向镜像；
 * 5. inspect_node 返回 wiring、pairedRelayUids、exposedControls 与 paramValues；
 * 6. GRAPH_OP_SPEC 与 AssistantService 提示词对齐 13 类节点、wiring 自动镜像与 list_prefabs({ prefabId }) 规范。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ASSISTANT_TOOL_NAMES,
  AssistantService,
  buildAssistantTools,
  buildCopilotTools,
  compactPrefab,
  COPILOT_TOOL_NAMES,
  CORE_DEFAULT_KEYS,
  GRAPH_OP_SPEC,
  InMemoryProposalSink,
  isValidGraphOps,
  PREFAB_ENTRY_BUDGET_BYTES,
  renderAssistantSystemPrompt,
  summarizeToolResult,
  type CopilotSession,
  type CreateCopilotSessionDeps,
  type SessionRunner,
} from "@calcite/copilot";
import { compileGraphV2, GraphEditor, GraphPackageStore } from "@calcite/graph";
import { BUILTIN_PREFABS, PrefabRegistry } from "@calcite/prefab";

function makeWorkspace(): {
  dir: string;
  store: GraphPackageStore;
  prefabs: PrefabRegistry;
  editor: GraphEditor;
} {
  const dir = mkdtempSync(join(tmpdir(), "calcite-ai-prefab-wiring-"));
  const store = new GraphPackageStore(dir);
  const prefabs = new PrefabRegistry({ workspaceDir: dir });
  prefabs.loadAll();
  const editor = new GraphEditor({ store, prefabs, now: () => 1_700_000_000_000 });
  store.commitVersion({
    schemaVersion: 2,
    id: "g_test",
    name: "测试图",
    profileTags: [],
    version: 1,
    maxLoopCount: 5,
    blackboard: {},
    nodes: {},
    edges: {},
  });
  return { dir, store, prefabs, editor };
}

function parseToolText(result: unknown): unknown {
  const rec = result as { content: Array<{ type: string; text: string }> };
  return JSON.parse(rec.content[0]!.text);
}

test("全部 73 个内置预制件均携带已冻结英文 canonical，且 4 个布线预制件含端口说明", () => {
  assert.equal(BUILTIN_PREFABS.length, 75);
  for (const def of BUILTIN_PREFABS) {
    assert.ok(def.canonical, `${def.id} 缺少 canonical`);
    assert.ok(Object.isFrozen(def.canonical), `${def.id}.canonical 必须被深度冻结`);
    assert.ok(def.canonical.nameEn.trim().length > 0, `${def.id}.canonical.nameEn 不能为空`);
    assert.ok(def.canonical.descriptionEn.trim().length > 0, `${def.id}.canonical.descriptionEn 不能为空`);
    assert.ok(
      /^[\x20-\x7E]+$/.test(def.canonical.nameEn),
      `${def.id}.canonical.nameEn 应为精简英文：${def.canonical.nameEn}`,
    );
    assert.ok(
      /^[\x20-\x7E]+$/.test(def.canonical.descriptionEn),
      `${def.id}.canonical.descriptionEn 应为精简英文：${def.canonical.descriptionEn}`,
    );
  }

  const byId = new Map(BUILTIN_PREFABS.map((d) => [d.id, d]));
  const reroute = byId.get("builtin:wiring-reroute")!;
  assert.ok(reroute.defaults.ports?.inputs?.[0]?.description, "reroute 输入端口应有 description");
  assert.ok(reroute.defaults.ports?.outputs?.[0]?.description, "reroute 输出端口应有 description");

  const hub = byId.get("builtin:wiring-hub")!;
  assert.ok(hub.description.includes("1:1"), "hub 描述应说明 1:1 通道映射");
  assert.ok(hub.defaults.ports?.inputs?.[0]?.description, "hub __add__ 端口应有 description");

  const relayIn = byId.get("builtin:wiring-relay-in")!;
  assert.ok(relayIn.description.includes("groupId"), "relay_in 描述应说明按 groupId 配对");
  assert.ok(relayIn.defaults.ports?.inputs?.[0]?.description, "relay_in __add__ 端口应有 description");

  const relayOut = byId.get("builtin:wiring-relay-out")!;
  assert.ok(relayOut.description.includes("groupId"), "relay_out 描述应说明按 groupId 绑定");
});

test("compactPrefab：守住 240B 预算、优先英文 canonical、标注非 node assetKind", () => {
  const { dir, prefabs } = makeWorkspace();
  try {
    prefabs.save({
      id: "ws:custom-pack",
      name: "审批流模板包",
      description: "包含工程师与验收官的标准闭环模板包，可直接展开复用",
      category: "custom",
      icon: "box",
      primitive: "worker",
      assetKind: "pack",
      defaults: { label: "审批流模板包" },
      pack: {
        nodes: [
          { localId: "w1", prefabId: "builtin:engineer", primitive: "worker", overrides: { label: "工程师" }, layout: { x: 0, y: 0 } },
          { localId: "j1", prefabId: "builtin:inspector", primitive: "judge", overrides: { label: "验收官" }, layout: { x: 300, y: 0 } },
        ],
        edges: [{ fromLocalId: "w1", toLocalId: "j1", kind: "required" }],
      },
    });

    const entries = prefabs.list().map(compactPrefab);
    for (const entry of entries) {
      const bytes = Buffer.byteLength(JSON.stringify(entry), "utf8");
      assert.ok(bytes <= PREFAB_ENTRY_BUDGET_BYTES, `${entry.id} 超预算：${bytes} > ${PREFAB_ENTRY_BUDGET_BYTES}`);
      assert.ok(entry.oneLineDesc.length > 0, `${entry.id} oneLineDesc 为空`);
    }
    const chamber = entries.find((e) => e.id === "builtin:chamber")!;
    assert.equal(chamber.assetKind, "chamber");
    assert.ok(/^[\x20-\x7E…]+$/.test(chamber.oneLineDesc), `内置件 compactPrefab 应优先英文描述：${chamber.oneLineDesc}`);

    const pack = entries.find((e) => e.id === "ws:custom-pack")!;
    assert.equal(pack.assetKind, "pack");
    assert.ok(pack.oneLineDesc.includes("审批流") || pack.oneLineDesc.includes("工程师"), "自定义 ws:* 应回落到用户中文描述");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("list_prefabs：不增工具名，支持 prefabId 全量人机手册、目录端口摘要与 ws:* 全文不截断", async () => {
  const { dir, store, prefabs } = makeWorkspace();
  try {
    const longCustomDesc =
      "这是团队自定义的角色原画精修专家预制件：输入口 style_guide 接收美术规范文档，ref_sheet 接收三视图参考，输出口 final_art 产出高清定稿；请务必配合 aspect_ratio 与 quality_tier 控件使用。" +
      "补充说明：严禁忽略背景透视检查与人物比例复核，需在输出说明中标注所使用的风格锚点与修正项。";
    assert.ok(Buffer.byteLength(longCustomDesc, "utf8") > PREFAB_ENTRY_BUDGET_BYTES);

    prefabs.save({
      id: "ws:art-polisher",
      name: "原画精修师",
      description: longCustomDesc,
      category: "custom",
      icon: "image",
      primitive: "worker",
      defaults: {
        label: "原画精修师",
        nodeClass: "media_image",
        toolMode: "none",
        tools: [],
        ports: {
          inputs: [
            {
              id: "style_guide",
              label: "美术规范",
              dataType: "text",
              role: "context",
              description: "项目画风约束与色板规范",
              delivery: "inline",
            },
            {
              id: "ref_sheet",
              label: "参考三视图",
              dataType: "image",
              role: "required",
              multiple: true,
              description: "角色设定参考图",
            },
          ],
          outputs: [
            {
              id: "final_art",
              label: "精修成图",
              dataType: "image",
              role: "normal",
              bundleMode: "single",
            },
          ],
        },
        mediaGen: { kind: "image", aspectRatio: "16:9", resolution: "2048x1152", count: 2 },
        exposedControls: [
          {
            key: "aspect_ratio",
            label: "画幅比例",
            type: "select",
            defaultValue: "16:9",
            bindPath: "mediaGen.aspectRatio",
            description: "输出画幅",
            options: [
              { value: "16:9", label: "横屏 16:9" },
              { value: "9:16", label: "竖屏 9:16" },
            ],
          },
          {
            key: "batch_count",
            label: "出图张数",
            type: "slider",
            defaultValue: 2,
            min: 1,
            max: 4,
            step: 1,
            unit: "张",
            bindPath: "mediaGen.count",
          },
        ],
        paramValues: { aspect_ratio: "16:9", batch_count: 2 },
      },
    });

    prefabs.save({
      id: "ws:starter-pack",
      name: "图文生产包",
      description: "两节点图文生产模板包",
      category: "custom",
      icon: "layers",
      primitive: "worker",
      assetKind: "pack",
      defaults: { label: "图文生产包" },
      pack: {
        nodes: [
          { localId: "src", prefabId: "builtin:source-task", primitive: "source", overrides: { label: "需求源" }, layout: { x: 0, y: 0 } },
          { localId: "draw", prefabId: "builtin:media-image", primitive: "worker", overrides: { label: "出图" }, layout: { x: 320, y: 0 } },
        ],
        edges: [{ fromLocalId: "src", toLocalId: "draw", toPort: "prompt", kind: "required" }],
      },
    });

    // 白名单严格不变
    assert.equal(COPILOT_TOOL_NAMES.length, 4);
    assert.equal(ASSISTANT_TOOL_NAMES.length, 34);

    const sink = new InMemoryProposalSink();
    const tools = buildCopilotTools({ graphId: "g_test", store, prefabs, sink });
    const listPrefabs = tools.find((t) => t.name === "list_prefabs")!;

    // 1) 目录模式按 nodeClass="wiring" 过滤 + 端口摘要
    const wiringList = parseToolText(
      await listPrefabs.execute("c1", { nodeClass: "wiring" }, undefined, undefined, {} as never),
    ) as Array<{ id: string; nameEn?: string; description: string; ports?: { in?: string[]; out?: string[] } }>;
    assert.equal(wiringList.length, 4);
    const rerouteRow = wiringList.find((p) => p.id === "builtin:wiring-reroute")!;
    assert.equal(rerouteRow.nameEn, "Reroute Dot");
    assert.deepEqual(rerouteRow.ports, { in: ["in:any"], out: ["out:any"] });

    // 2) 目录模式支持英文 query 搜索 canonical
    const relayHits = parseToolText(
      await listPrefabs.execute("c2", { query: "Wireless" }, undefined, undefined, {} as never),
    ) as Array<{ id: string }>;
    assert.ok(relayHits.some((p) => p.id === "builtin:wiring-relay-in"));
    assert.ok(relayHits.some((p) => p.id === "builtin:wiring-relay-out"));

    // 3) prefabId 全量手册：自定义 ws:* 完整未截断描述 + 精确 ports + exposedControls + defaults
    const customRaw = await listPrefabs.execute(
      "c3",
      { prefabId: "ws:art-polisher" },
      undefined,
      undefined,
      {} as never,
    );
    const customManual = parseToolText(customRaw) as {
      id: string;
      description: string;
      nodeClass: string;
      assetKind: string;
      builtin: boolean;
      ports: { inputs: Array<{ id: string; description?: string; delivery?: string }>; outputs: Array<{ id: string }> };
      exposedControls: Array<{ key: string; bindPath?: string; min?: number; max?: number; options?: unknown[] }>;
      defaults: { mediaGen?: { aspectRatio?: string }; paramValues?: Record<string, unknown> };
    };
    assert.equal(customManual.id, "ws:art-polisher");
    assert.equal(customManual.description, longCustomDesc, "自定义 ws:* 描述必须原样完整返回，严禁截断");
    assert.equal(customManual.nodeClass, "media_image");
    assert.equal(customManual.assetKind, "node");
    assert.equal(customManual.builtin, false);
    assert.equal(customManual.ports.inputs.length, 2);
    assert.equal(customManual.ports.inputs[0]!.description, "项目画风约束与色板规范");
    assert.equal(customManual.ports.inputs[0]!.delivery, "inline");
    assert.equal(customManual.ports.outputs[0]!.id, "final_art");
    assert.equal(customManual.exposedControls.length, 2);
    assert.equal(customManual.exposedControls[0]!.bindPath, "mediaGen.aspectRatio");
    assert.equal(customManual.exposedControls[1]!.max, 4);
    assert.equal(customManual.defaults.mediaGen?.aspectRatio, "16:9");
    assert.deepEqual(customManual.defaults.paramValues, { aspect_ratio: "16:9", batch_count: 2 });
    assert.equal(summarizeToolResult("list_prefabs", customRaw), "ws:art-polisher · 原画精修师");

    // 4) prefabId 全量手册：内置布线件携带 canonical + usageHintEn + defaults.wiring
    const relayManual = parseToolText(
      await listPrefabs.execute("c4", { prefabId: "builtin:wiring-relay-in" }, undefined, undefined, {} as never),
    ) as {
      canonical?: { nameEn: string; descriptionEn: string; usageHintEn?: string };
      defaults: { wiring?: { kind: string; groupId?: string } };
      ports: { inputs: Array<{ id: string; description?: string }> };
    };
    assert.equal(relayManual.canonical?.nameEn, "Relay In");
    assert.ok(relayManual.canonical?.usageHintEn?.includes("groupId"));
    assert.equal(relayManual.defaults.wiring?.kind, "relay_in");
    assert.ok(relayManual.ports.inputs[0]?.description);

    // 5) prefabId 全量手册：pack 资产携带 pack.nodes / pack.edges 展开蓝图
    const packManual = parseToolText(
      await listPrefabs.execute("c5", { prefabId: "ws:starter-pack" }, undefined, undefined, {} as never),
    ) as {
      assetKind: string;
      pack?: { nodeCount: number; edgeCount: number; nodes: Array<{ localId: string }>; edges: Array<{ toPort?: string }> };
    };
    assert.equal(packManual.assetKind, "pack");
    assert.equal(packManual.pack?.nodeCount, 2);
    assert.equal(packManual.pack?.edgeCount, 1);
    assert.equal(packManual.pack?.edges[0]?.toPort, "prompt");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GraphEditor 纯布线守卫：自动补齐 ports + relay_in→relay_out 正向镜像 + relay_out 反向镜像", async () => {
  const { dir, store, prefabs, editor } = makeWorkspace();
  try {
    // 1) AI 仅声明 wiring.channels（未手写 ports），且先建 relay_in 再建空 relay_out
    const step1 = await editor.apply("g_test", {
      baseVersion: 1,
      idempotencyKey: "k-wiring-1",
      commitMode: "draft",
      ops: [
        { op: "instantiate_prefab", uid: "src", prefabId: "builtin:source-task" },
        { op: "instantiate_prefab", uid: "eng", prefabId: "builtin:engineer" },
        {
          op: "instantiate_prefab",
          uid: "hub1",
          prefabId: "builtin:wiring-hub",
          overrides: {
            wiring: {
              kind: "hub",
              channels: [
                { id: "ch_1", label: "主提示词", dataType: "text" },
                { id: "ch_2", label: "参考图", dataType: "image" },
              ],
            },
          },
        },
        {
          op: "instantiate_prefab",
          uid: "rin",
          prefabId: "builtin:wiring-relay-in",
          overrides: {
            wiring: {
              kind: "relay_in",
              groupId: "g_bus",
              groupName: "核心资产总线",
              color: "#10b981",
              channels: [{ id: "ch_1", label: "主提示词", dataType: "text" }],
            },
          },
        },
        // 反向镜像：新建空 channels 的 relay_out，自动继承同组 active relay_in 的 groupName/color/channels/ports
        {
          op: "instantiate_prefab",
          uid: "rout_a",
          prefabId: "builtin:wiring-relay-out",
          overrides: {
            wiring: { kind: "relay_out", groupId: "g_bus" },
          },
        },
        // 不同组 relay_out 不应被串扰
        {
          op: "instantiate_prefab",
          uid: "rout_other",
          prefabId: "builtin:wiring-relay-out",
          overrides: {
            wiring: { kind: "relay_out", groupId: "g_other", groupName: "独立组", color: "#f97316", channels: [] },
          },
        },
        { op: "add_edge", edge: { id: "e1", from: "src", to: "hub1", toPort: "ch_1", kind: "required", enabled: true } },
        { op: "add_edge", edge: { id: "e2", from: "hub1", fromPort: "ch_1", to: "rin", toPort: "ch_1", kind: "required", enabled: true } },
        { op: "add_edge", edge: { id: "e3", from: "rout_a", fromPort: "ch_1", to: "eng", kind: "required", enabled: true } },
      ],
    });
    assert.equal(step1.ok, true, JSON.stringify(step1));
    const topo1 = store.loadTopology("g_test")!;

    // hub1 自动补齐 ports（含 __add__ 开放槽与同名输出）
    assert.deepEqual(
      topo1.nodes["hub1"]!.overrides.ports?.inputs?.map((p) => p.id),
      ["ch_1", "ch_2", "__add__"],
    );
    assert.deepEqual(
      topo1.nodes["hub1"]!.overrides.ports?.outputs?.map((p) => p.id),
      ["ch_1", "ch_2"],
    );

    // rin 自动补齐 ports
    assert.deepEqual(
      topo1.nodes["rin"]!.overrides.ports?.inputs?.map((p) => p.id),
      ["ch_1", "__add__"],
    );
    assert.deepEqual(topo1.nodes["rin"]!.overrides.ports?.outputs, []);

    // rout_a 自动反向镜像自 rin
    assert.equal(topo1.nodes["rout_a"]!.overrides.wiring?.groupName, "核心资产总线");
    assert.equal(topo1.nodes["rout_a"]!.overrides.wiring?.color, "#10b981");
    assert.deepEqual(topo1.nodes["rout_a"]!.overrides.wiring?.channels, [
      { id: "ch_1", label: "主提示词", dataType: "text" },
    ]);
    assert.deepEqual(
      topo1.nodes["rout_a"]!.overrides.ports?.outputs?.map((p) => p.id),
      ["ch_1"],
    );
    assert.deepEqual(topo1.nodes["rout_other"]!.overrides.wiring?.channels, []);

    // 编译期透明缝合直连 src -> eng
    const plan = compileGraphV2(topo1, prefabs);
    assert.equal(Object.values(plan.edges).some((e) => e.from === "src" && e.to === "eng"), true);

    // 2) 正向镜像：patch_node_overrides 修改 rin 的 channels/groupName/color，同组所有 active relay_out 自动同步
    const step2 = await editor.apply("g_test", {
      baseVersion: 1,
      idempotencyKey: "k-wiring-2",
      commitMode: "draft",
      ops: [
        {
          op: "patch_node_overrides",
          uid: "rin",
          patch: {
            wiring: {
              groupName: "总控总线 v2",
              color: "#8b5cf6",
              channels: [
                { id: "ch_1", label: "主提示词", dataType: "text" },
                { id: "ch_2", label: "规范附件", dataType: "file" },
              ],
            } as never,
          },
        },
      ],
    });
    assert.equal(step2.ok, true, JSON.stringify(step2));
    const topo2 = store.loadTopology("g_test")!;
    assert.equal(topo2.nodes["rin"]!.overrides.wiring?.kind, "relay_in", "浅合并后 kind 不应丢失");
    assert.equal(topo2.nodes["rin"]!.overrides.wiring?.groupId, "g_bus", "浅合并后 groupId 不应丢失");
    assert.deepEqual(
      topo2.nodes["rin"]!.overrides.ports?.inputs?.map((p) => p.id),
      ["ch_1", "ch_2", "__add__"],
    );
    assert.equal(topo2.nodes["rout_a"]!.overrides.wiring?.groupName, "总控总线 v2");
    assert.equal(topo2.nodes["rout_a"]!.overrides.wiring?.color, "#8b5cf6");
    assert.deepEqual(
      topo2.nodes["rout_a"]!.overrides.ports?.outputs?.map((p) => `${p.id}:${p.dataType}`),
      ["ch_1:text", "ch_2:file"],
    );
    assert.equal(topo2.nodes["rout_other"]!.overrides.wiring?.groupName, "独立组");

    // 3) 若传入失同步 ports，内核自动修复以匹配 wiring.channels
    const step3 = await editor.apply("g_test", {
      baseVersion: 1,
      idempotencyKey: "k-wiring-3",
      commitMode: "draft",
      ops: [
        {
          op: "instantiate_prefab",
          uid: "hub_stale",
          prefabId: "builtin:wiring-hub",
          overrides: {
            wiring: { kind: "hub", channels: [{ id: "ch_9", label: "新线", dataType: "json" }] },
            ports: { inputs: [{ id: "stale", label: "旧端口", dataType: "text" }], outputs: [] },
          },
        },
      ],
    });
    assert.equal(step3.ok, true);
    const topo3 = store.loadTopology("g_test")!;
    assert.deepEqual(
      topo3.nodes["hub_stale"]!.overrides.ports?.inputs?.map((p) => p.id),
      ["ch_9", "__add__"],
    );
    assert.deepEqual(
      topo3.nodes["hub_stale"]!.overrides.ports?.outputs?.map((p) => p.id),
      ["ch_9"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("inspect_node 返回 wiring、pairedRelayUids、exposedControls 与 paramValues", async () => {
  const { dir, store, prefabs, editor } = makeWorkspace();
  try {
    const applied = await editor.apply("g_test", {
      baseVersion: 1,
      idempotencyKey: "k-inspect-1",
      commitMode: "draft",
      ops: [
        {
          op: "instantiate_prefab",
          uid: "rin_1",
          prefabId: "builtin:wiring-relay-in",
          overrides: {
            wiring: {
              kind: "relay_in",
              groupId: "g_pair",
              groupName: "配对组",
              channels: [{ id: "ch_1", label: "文本", dataType: "text" }],
            },
          },
        },
        {
          op: "instantiate_prefab",
          uid: "rout_1",
          prefabId: "builtin:wiring-relay-out",
          overrides: { wiring: { kind: "relay_out", groupId: "g_pair" } },
        },
        {
          op: "instantiate_prefab",
          uid: "rout_2",
          prefabId: "builtin:wiring-relay-out",
          overrides: { wiring: { kind: "relay_out", groupId: "g_pair" } },
        },
        {
          op: "instantiate_prefab",
          uid: "draw_ctrl",
          prefabId: "builtin:media-image",
          overrides: {
            exposedControls: [
              { key: "seed", label: "随机种子", type: "seed", defaultValue: 42, bindPath: "mediaGen.seed" },
            ],
            paramValues: { seed: 99 },
          },
        },
      ],
    });
    assert.equal(applied.ok, true);

    const sink = new InMemoryProposalSink();
    const tools = buildAssistantTools({ graphId: "g_test", store, prefabs, sink });
    const inspectNode = tools.find((t) => t.name === "inspect_node")!;

    const rinInfo = parseToolText(
      await inspectNode.execute("i1", { uid: "rin_1" }, undefined, undefined, {} as never),
    ) as {
      nodeClass: string;
      wiring?: { kind: string; groupId?: string };
      pairedRelayUids?: string[];
    };
    assert.equal(rinInfo.nodeClass, "wiring");
    assert.equal(rinInfo.wiring?.kind, "relay_in");
    assert.equal(rinInfo.wiring?.groupId, "g_pair");
    assert.deepEqual(rinInfo.pairedRelayUids, ["rout_1", "rout_2"]);

    const routInfo = parseToolText(
      await inspectNode.execute("i2", { uid: "rout_1" }, undefined, undefined, {} as never),
    ) as {
      wiring?: { kind: string; channels?: unknown[] };
      pairedRelayUids?: string[];
    };
    assert.equal(routInfo.wiring?.kind, "relay_out");
    assert.equal(routInfo.wiring?.channels?.length, 1);
    assert.deepEqual(routInfo.pairedRelayUids, ["rin_1"]);

    const drawInfo = parseToolText(
      await inspectNode.execute("i3", { uid: "draw_ctrl" }, undefined, undefined, {} as never),
    ) as {
      exposedControls?: Array<{ key: string }>;
      paramValues?: Record<string, unknown>;
    };
    assert.equal(drawInfo.exposedControls?.[0]?.key, "seed");
    assert.deepEqual(drawInfo.paramValues, { seed: 99 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GRAPH_OP_SPEC 与 AssistantService 提示词对齐 18 类节点、W29 应用节点/return 边、wiring 自动镜像与 list_prefabs({ prefabId })", async () => {
  assert.ok(GRAPH_OP_SPEC.includes("18 类"), "GRAPH_OP_SPEC 应升级为 18 类");
  assert.ok(GRAPH_OP_SPEC.includes("builtin:work-terminal"), "GRAPH_OP_SPEC 应文档化 work_terminal 预制件");
  assert.ok(GRAPH_OP_SPEC.includes("builtin:work-browser"), "GRAPH_OP_SPEC 应文档化 work_browser 预制件");
  assert.ok(GRAPH_OP_SPEC.includes("returnPolicy"), "GRAPH_OP_SPEC 应文档化 return 回环边与策略");
  assert.ok(GRAPH_OP_SPEC.includes("builtin:wiring-relay-in"), "GRAPH_OP_SPEC 应文档化 wiring 预制件");
  assert.ok(GRAPH_OP_SPEC.includes("list_prefabs({ prefabId })"), "GRAPH_OP_SPEC 应指导先查完整手册");

  // 验证 GRAPH_OP_SPEC 中的布线示例 C 与 W29 return 边示例可通过 Schema 校验
  const wiringExampleOps = [
    { op: "instantiate_prefab", uid: "src", prefabId: "builtin:source-task" },
    { op: "instantiate_prefab", uid: "eng", prefabId: "builtin:engineer" },
    {
      op: "instantiate_prefab",
      uid: "rin",
      prefabId: "builtin:wiring-relay-in",
      overrides: {
        wiring: {
          kind: "relay_in",
          groupId: "g_assets",
          groupName: "Assets",
          channels: [{ id: "ch_1", label: "Prompt", dataType: "text" }],
        },
      },
    },
    {
      op: "instantiate_prefab",
      uid: "rout",
      prefabId: "builtin:wiring-relay-out",
      overrides: { wiring: { kind: "relay_out", groupId: "g_assets" } },
    },
    { op: "add_edge", edge: { id: "e_in", from: "src", to: "rin", toPort: "ch_1", kind: "required", enabled: true } },
    { op: "add_edge", edge: { id: "e_out", from: "rout", fromPort: "ch_1", to: "eng", kind: "required", enabled: true } },
    {
      op: "add_edge",
      edge: {
        id: "e_ret",
        from: "loop_back",
        fromPort: "return",
        to: "loop_drv",
        kind: "return",
        enabled: true,
        returnPolicy: { resetMode: "warm", maxIterations: 10, cooldownMs: 0 },
      },
    },
    {
      op: "upsert_blackboard_slot",
      slot: { key: "app_state", title: "App State", valueType: "json", persistAcrossRuns: true, initialValue: { count: 0 } },
    },
  ];
  assert.equal(isValidGraphOps(wiringExampleOps), true);

  const { dir, store, prefabs } = makeWorkspace();
  try {
    let capturedPrompt = "";
    const runner: SessionRunner = {
      async createSession(deps: CreateCopilotSessionDeps): Promise<CopilotSession> {
        capturedPrompt = deps.systemPrompt;
        return {
          async run() {},
          getActiveToolNames: () => [...ASSISTANT_TOOL_NAMES],
          getLastAssistantText: () => "ok",
          async dispose() {},
        };
      },
    };
    const svc = new AssistantService({ workspaceDir: dir, store, prefabs, sessionRunner: runner });
    const thread = svc.createThread("g_test", "prompt-check");
    await svc.sendMessage("g_test", thread.threadId, "你好");
    assert.ok(capturedPrompt.includes("18 类一等节点"), "Assistant systemPrompt 应包含 18 类一等节点");
    assert.ok(capturedPrompt.includes("work_terminal/work_browser/flow_loop"), "Assistant systemPrompt 应包含 W29 应用节点");
    assert.ok(capturedPrompt.includes("builtin:wiring-relay-in"), "Assistant systemPrompt 应包含 wiring 预制件");
    assert.ok(capturedPrompt.includes("list_prefabs({ prefabId })"), "Assistant systemPrompt 应指导调用 list_prefabs({ prefabId })");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("强制门禁：所有内置预制件均已完成 AI 助手适配（CORE_DEFAULT_KEYS / list_prefabs / inspect_node / GRAPH_OP_SPEC / validate_ops）", async () => {
  // 1. 任何新增内置预制件若在 defaults 中引入了专属 NodeConfig 配置块，必须同步登记到 CORE_DEFAULT_KEYS，否则门禁立即拦截！
  const BASE_PREFAB_DEFAULT_KEYS = new Set<string>([
    "label",
    "persona",
    "model",
    "provider",
    "toolMode",
    "tools",
    "references",
    "outputContract",
    "joinPolicy",
    "retry",
    "blackboardReads",
    "blackboardWrites",
    "snapshotBeforeRun",
    "nodeClass",
    "ports",
    "exposedControls",
    "presentation",
    "mountGrants",
    "timeoutMs",
  ]);
  const coreKeySet = new Set<string>(CORE_DEFAULT_KEYS);
  const missingCoreKeys: string[] = [];
  for (const def of BUILTIN_PREFABS) {
    for (const key of Object.keys(def.defaults ?? {})) {
      if (!BASE_PREFAB_DEFAULT_KEYS.has(key) && !coreKeySet.has(key)) {
        missingCoreKeys.push(`${def.id}.defaults.${key}`);
      }
    }
  }
  assert.deepEqual(
    missingCoreKeys,
    [],
    `新增内置节点配置块未同步登记到 packages/copilot/src/tools/asset-and-prefab.tools.ts 的 CORE_DEFAULT_KEYS：${missingCoreKeys.join(", ")}`,
  );

  // 2. GRAPH_OP_SPEC 必须收录 Wave 30 + Phase 2 新内置节点、黑板 reducer/messages、interrupt、Map-Reduce 与场景能力
  assert.ok(GRAPH_OP_SPEC.includes("builtin:agent-llm-step"), "GRAPH_OP_SPEC 缺少 builtin:agent-llm-step");
  assert.ok(GRAPH_OP_SPEC.includes("builtin:tool-node"), "GRAPH_OP_SPEC 缺少 builtin:tool-node");
  assert.ok(GRAPH_OP_SPEC.includes("builtin:media-video-compose"), "GRAPH_OP_SPEC 缺少 builtin:media-video-compose");
  assert.ok(GRAPH_OP_SPEC.includes("builtin:media-audio"), "GRAPH_OP_SPEC 缺少 builtin:media-audio");
  assert.ok(GRAPH_OP_SPEC.includes("builtin:state-reducer"), "GRAPH_OP_SPEC 缺少 builtin:state-reducer");
  assert.ok(GRAPH_OP_SPEC.includes("custom_schema"), "GRAPH_OP_SPEC 缺少 custom_schema");
  assert.ok(GRAPH_OP_SPEC.includes("diffusionPolicy"), "GRAPH_OP_SPEC 缺少 diffusionPolicy");
  assert.ok(GRAPH_OP_SPEC.includes("append_by_id"), "GRAPH_OP_SPEC 缺少 messages append_by_id reducer");
  assert.ok(GRAPH_OP_SPEC.includes("mapMode"), "GRAPH_OP_SPEC 缺少 chamber/subgraph mapMode");
  assert.ok(GRAPH_OP_SPEC.includes("sessionKeyPath"), "GRAPH_OP_SPEC 缺少 webhook sessionKeyPath");
  assert.ok(GRAPH_OP_SPEC.includes("overrides.interrupt"), "GRAPH_OP_SPEC 缺少节点级 interrupt 断点说明");
  assert.ok(GRAPH_OP_SPEC.includes("builtin:agent-codex"), "GRAPH_OP_SPEC 缺少 builtin:agent-codex");
  assert.ok(GRAPH_OP_SPEC.includes("builtin:mcp-tool-node"), "GRAPH_OP_SPEC 缺少 builtin:mcp-tool-node");
  assert.ok(GRAPH_OP_SPEC.includes("externalAgent"), "GRAPH_OP_SPEC 缺少 externalAgent 配置说明");
  assert.ok(GRAPH_OP_SPEC.includes("mcpToolNode"), "GRAPH_OP_SPEC 缺少 mcpToolNode 配置说明");
  assert.ok(GRAPH_OP_SPEC.includes("pool:codex"), "GRAPH_OP_SPEC 缺少监督扩散 pool:codex 说明");

  const sysPrompt = renderAssistantSystemPrompt({
    graphId: "g_test",
    history: [],
    toolNames: ["list_prefabs"],
  });
  assert.ok(sysPrompt.includes("builtin:agent-codex"), "Assistant 系统提示必须包含 builtin:agent-codex 发现指引");
  assert.ok(sysPrompt.includes("pool:codex"), "Assistant 系统提示必须包含 pool:codex 指引");
  assert.ok(sysPrompt.includes("builtin:mcp-tool-node"), "Assistant 系统提示必须包含 builtin:mcp-tool-node 发现指引");

  // 3. 端到端实测 AI 助手工具：list_prefabs({ prefabId }) / inspect_node / validate_ops 完整兼容 Wave 30 LangGraph ReAct 闭环
  const { dir, store, prefabs, editor } = makeWorkspace();
  try {
    const sink = new InMemoryProposalSink();
    const tools = buildAssistantTools({ graphId: "g_test", store, prefabs, sink });
    const listPrefabs = tools.find((t) => t.name === "list_prefabs")!;
    const inspectNode = tools.find((t) => t.name === "inspect_node")!;
    const validateOps = tools.find((t) => t.name === "validate_ops")!;

    const brainManual = parseToolText(
      await listPrefabs.execute("m1", { prefabId: "builtin:agent-llm-step" }, undefined, undefined, {} as never),
    ) as {
      id: string;
      defaults?: { stepMode?: string; stateBinding?: { messagesKey?: string } };
      ports?: { outputs?: Array<{ id: string }> };
    };
    assert.equal(brainManual.id, "builtin:agent-llm-step");
    assert.equal(brainManual.defaults?.stepMode, "single_turn");
    assert.equal(brainManual.defaults?.stateBinding?.messagesKey, "messages");
    assert.deepEqual(
      brainManual.ports?.outputs?.map((p) => p.id),
      ["tool_calls", "final"],
    );

    const toolNodeManual = parseToolText(
      await listPrefabs.execute("m2", { prefabId: "builtin:tool-node" }, undefined, undefined, {} as never),
    ) as {
      id: string;
      defaults?: { toolNode?: { enabled?: boolean; messagesKey?: string } };
    };
    assert.equal(toolNodeManual.id, "builtin:tool-node");
    assert.equal(toolNodeManual.defaults?.toolNode?.enabled, true);
    assert.equal(toolNodeManual.defaults?.toolNode?.messagesKey, "messages");

    // GRAPH_OP_SPEC 示例 E：LangGraph ReAct 双节点闭环通过 TypeBox Schema + validate_ops 零错误！
    const reactExampleOps = [
      {
        op: "upsert_blackboard_slot",
        slot: { key: "messages", title: "对话消息流", valueType: "messages", reducer: "append_by_id", initialValue: [] },
      },
      { op: "instantiate_prefab", uid: "src", prefabId: "builtin:source-task" },
      {
        op: "instantiate_prefab",
        uid: "brain",
        prefabId: "builtin:agent-llm-step",
        overrides: {
          tools: ["read", "write"],
          stateBinding: { messagesKey: "messages", autoAppendMessages: true },
          interrupt: { before: false, after: false },
        },
      },
      {
        op: "instantiate_prefab",
        uid: "tools",
        prefabId: "builtin:tool-node",
        overrides: {
          toolNode: { enabled: true, tools: ["read", "write"], parallel: true, messagesKey: "messages", autoReturn: true },
          interrupt: { before: true, editableStateKeys: ["messages"] },
        },
      },
      { op: "instantiate_prefab", uid: "out", prefabId: "builtin:sink-preview" },
      { op: "add_edge", edge: { id: "e1", from: "src", to: "brain", kind: "required", enabled: true } },
      {
        op: "add_edge",
        edge: { id: "e2", from: "brain", fromPort: "tool_calls", to: "tools", toPort: "in", kind: "conditional", conditionRoute: "tool_calls", enabled: true },
      },
      {
        op: "add_edge",
        edge: { id: "e3", from: "tools", fromPort: "out", to: "brain", toPort: "in", kind: "return", returnPolicy: { resetMode: "warm", maxIterations: 8 }, enabled: true },
      },
      {
        op: "add_edge",
        edge: { id: "e4", from: "brain", fromPort: "final", to: "out", kind: "conditional", conditionRoute: "final", enabled: true },
      },
    ];
    assert.equal(isValidGraphOps(reactExampleOps), true, "Wave 30 示例 E 必须通过 GraphOp TypeBox Schema");

    const val = parseToolText(
      await validateOps.execute("v1", { ops: reactExampleOps }, undefined, undefined, {} as never),
    ) as { ok: boolean; errors: unknown[] };
    assert.equal(val.ok, true, `Wave 30 示例 E 校验失败：${JSON.stringify(val.errors)}`);
    assert.equal(val.errors.length, 0);

    // 真实落图后通过 inspect_node 校验透出 stepMode / stateBinding / toolNode / interrupt
    const applied = await editor.apply("g_test", {
      baseVersion: 1,
      ops: reactExampleOps as never,
      idempotencyKey: "idem-w30-adapt",
    });
    assert.equal(applied.ok, true);
    const brainInsp = parseToolText(
      await inspectNode.execute("i-brain", { uid: "brain" }, undefined, undefined, {} as never),
    ) as { stepMode?: string; stateBinding?: { messagesKey?: string } };
    assert.equal(brainInsp.stepMode, "single_turn");
    assert.equal(brainInsp.stateBinding?.messagesKey, "messages");

    const toolsInsp = parseToolText(
      await inspectNode.execute("i-tools", { uid: "tools" }, undefined, undefined, {} as never),
    ) as { toolNode?: { enabled?: boolean; tools?: string[] }; interrupt?: { before?: boolean } };
    assert.equal(toolsInsp.toolNode?.enabled, true);
    assert.deepEqual(toolsInsp.toolNode?.tools, ["read", "write"]);
    assert.equal(toolsInsp.interrupt?.before, true);

    // 4. Rule 5 端到端实测 Phase 2 三个新内置预制件（media-video-compose / media-audio / state-reducer）
    const composeManual = parseToolText(
      await listPrefabs.execute("m-vc", { prefabId: "builtin:media-video-compose" }, undefined, undefined, {} as never),
    ) as {
      id: string;
      nodeClass: string;
      defaults?: { videoCompose?: Record<string, unknown> };
      ports?: { inputs?: Array<{ id: string }>; outputs?: Array<{ id: string }> };
    };
    assert.equal(composeManual.id, "builtin:media-video-compose");
    assert.equal(composeManual.nodeClass, "media_video");
    assert.ok(composeManual.defaults?.videoCompose, "media-video-compose 手册必须透出 defaults.videoCompose");
    assert.deepEqual(
      composeManual.ports?.inputs?.map((p) => p.id),
      ["scenes", "images", "audio", "subtitles"],
    );
    assert.deepEqual(
      composeManual.ports?.outputs?.map((p) => p.id),
      ["video", "srt", "manifest"],
    );

    const audioManual = parseToolText(
      await listPrefabs.execute("m-ma", { prefabId: "builtin:media-audio" }, undefined, undefined, {} as never),
    ) as { id: string; nodeClass: string; defaults?: { mediaGen?: { kind?: string } } };
    assert.equal(audioManual.id, "builtin:media-audio");
    assert.equal(audioManual.nodeClass, "media_video");
    assert.equal(audioManual.defaults?.mediaGen?.kind, "audio");

    const reducerManual = parseToolText(
      await listPrefabs.execute("m-sr", { prefabId: "builtin:state-reducer" }, undefined, undefined, {} as never),
    ) as { id: string; nodeClass: string; defaults?: { script?: { systemOp?: string } } };
    assert.equal(reducerManual.id, "builtin:state-reducer");
    assert.equal(reducerManual.nodeClass, "script");
    assert.equal(reducerManual.defaults?.script?.systemOp, "state_patch");

    const phase2Ops = [
      { op: "instantiate_prefab", uid: "p2_audio", prefabId: "builtin:media-audio" },
      { op: "instantiate_prefab", uid: "p2_compose", prefabId: "builtin:media-video-compose" },
      { op: "instantiate_prefab", uid: "p2_reducer", prefabId: "builtin:state-reducer" },
      {
        op: "add_edge",
        edge: { id: "e_p2_1", from: "src", to: "p2_audio", toPort: "text", kind: "required", enabled: true },
      },
      {
        op: "add_edge",
        edge: { id: "e_p2_2", from: "p2_audio", fromPort: "audio", to: "p2_compose", toPort: "audio", kind: "required", enabled: true },
      },
      {
        op: "add_edge",
        edge: { id: "e_p2_3", from: "src", to: "p2_reducer", toPort: "in", kind: "required", enabled: true },
      },
    ];
    const p2Val = parseToolText(
      await validateOps.execute("v-p2", { ops: phase2Ops, mode: "compile" }, undefined, undefined, {} as never),
    ) as { ok: boolean; errors: unknown[] };
    assert.equal(p2Val.ok, true, `Phase 2 新节点 validate_ops 失败：${JSON.stringify(p2Val.errors)}`);
    const p2Applied = await editor.apply("g_test", {
      baseVersion: 2,
      ops: phase2Ops as never,
      idempotencyKey: "idem-p2-prefabs",
    });
    assert.equal(p2Applied.ok, true);
    const composeInsp = parseToolText(
      await inspectNode.execute("i-vc", { uid: "p2_compose" }, undefined, undefined, {} as never),
    ) as { videoCompose?: Record<string, unknown> };
    assert.ok(composeInsp.videoCompose, "inspect_node 必须顶层透出 videoCompose 配置块");

    // 5. Rule 5 端到端实测 Route B Stage 1 两个新内置预制件（builtin:agent-codex / builtin:mcp-tool-node）
    const codexManualRaw = await listPrefabs.execute(
      "m-codex",
      { prefabId: "builtin:agent-codex" },
      undefined,
      undefined,
      {} as never,
    );
    const codexManual = parseToolText(codexManualRaw) as {
      id: string;
      nodeClass: string;
      aiPrompt?: string;
      annotation?: unknown;
      defaults?: { externalAgent?: { enabled?: boolean; protocol?: string; command?: string; pluginId?: string } };
      ports?: { inputs?: Array<{ id: string }>; outputs?: Array<{ id: string }> };
    };
    assert.equal(codexManual.id, "builtin:agent-codex");
    assert.equal(codexManual.nodeClass, "agent");
    assert.equal(codexManual.annotation, undefined, "list_prefabs 严禁泄露 annotation.notes");
    assert.ok(
      typeof codexManual.aiPrompt === "string" && /^[\x20-\x7E]+$/.test(codexManual.aiPrompt),
      `builtin:agent-codex aiPrompt 必须为精简英文：${codexManual.aiPrompt}`,
    );
    assert.equal(codexManual.defaults?.externalAgent?.enabled, true);
    assert.equal(codexManual.defaults?.externalAgent?.protocol, "codex-jsonl");
    assert.equal(codexManual.defaults?.externalAgent?.pluginId, "builtin:codex-agent");
    assert.deepEqual(
      codexManual.ports?.inputs?.map((p) => p.id),
      ["task", "context"],
    );
    assert.deepEqual(
      codexManual.ports?.outputs?.map((p) => p.id),
      ["result", "diff"],
    );

    const mcpManualRaw = await listPrefabs.execute(
      "m-mcp",
      { prefabId: "builtin:mcp-tool-node" },
      undefined,
      undefined,
      {} as never,
    );
    const mcpManual = parseToolText(mcpManualRaw) as {
      id: string;
      nodeClass: string;
      aiPrompt?: string;
      annotation?: unknown;
      defaults?: { mcpToolNode?: { enabled?: boolean; serverId?: string; toolName?: string } };
      ports?: { inputs?: Array<{ id: string }>; outputs?: Array<{ id: string }> };
    };
    assert.equal(mcpManual.id, "builtin:mcp-tool-node");
    assert.equal(mcpManual.nodeClass, "script");
    assert.equal(mcpManual.annotation, undefined, "list_prefabs 严禁泄露 annotation.notes");
    assert.ok(
      typeof mcpManual.aiPrompt === "string" && /^[\x20-\x7E]+$/.test(mcpManual.aiPrompt),
      `builtin:mcp-tool-node aiPrompt 必须为精简英文：${mcpManual.aiPrompt}`,
    );
    assert.equal(mcpManual.defaults?.mcpToolNode?.enabled, true);
    assert.deepEqual(
      mcpManual.ports?.inputs?.map((p) => p.id),
      ["in", "args"],
    );
    assert.deepEqual(
      mcpManual.ports?.outputs?.map((p) => p.id),
      ["out", "json"],
    );

    const fakeOpenAiKey = "sk-proj-CodexEnvSecretNeverLeak9876543210";
    const stage1Ops = [
      {
        op: "instantiate_prefab",
        uid: "s1_codex",
        prefabId: "builtin:agent-codex",
        overrides: {
          externalAgent: {
            enabled: true,
            pluginId: "builtin:codex-agent",
            runtimeId: "codex",
            protocol: "codex-jsonl",
            command: "codex",
            sandboxMode: "workspace-write",
            env: {
              SAFE_REF: "secret://openai_main",
              LEAKED_KEY: fakeOpenAiKey,
              CUSTOM_API_TOKEN: "plain-sensitive-token-val",
              NODE_ENV: "production",
            },
          },
        },
      },
      {
        op: "instantiate_prefab",
        uid: "s1_mcp",
        prefabId: "builtin:mcp-tool-node",
        overrides: {
          mcpToolNode: {
            enabled: true,
            serverId: "docs",
            toolName: "search",
            argMapping: { query: "$input" },
            staticArgs: { topK: 5 },
          },
        },
      },
      {
        op: "add_edge",
        edge: { id: "e_s1_1", from: "src", to: "s1_codex", toPort: "task", kind: "required", enabled: true },
      },
      {
        op: "add_edge",
        edge: {
          id: "e_s1_2",
          from: "s1_codex",
          fromPort: "result",
          to: "s1_mcp",
          toPort: "in",
          kind: "required",
          enabled: true,
        },
      },
    ];
    assert.equal(isValidGraphOps(stage1Ops), true, "Route B Stage 1 示例 ops 必须通过 GraphOp TypeBox Schema");
    const s1Val = parseToolText(
      await validateOps.execute("v-s1", { ops: stage1Ops, mode: "compile" }, undefined, undefined, {} as never),
    ) as { ok: boolean; errors: unknown[] };
    assert.equal(s1Val.ok, true, `Route B Stage 1 新节点 validate_ops 失败：${JSON.stringify(s1Val.errors)}`);

    const s1Applied = await editor.apply("g_test", {
      baseVersion: 3,
      ops: stage1Ops as never,
      idempotencyKey: "idem-stage1-prefabs",
    });
    assert.equal(s1Applied.ok, true);

    const codexInspRaw = await inspectNode.execute("i-codex", { uid: "s1_codex" }, undefined, undefined, {} as never);
    const codexInspText = (codexInspRaw as { content: Array<{ text: string }> }).content[0]!.text;
    assert.equal(codexInspText.includes(fakeOpenAiKey), false, "inspect_node 严禁泄露 externalAgent.env 中的 sk- 明文密钥");
    assert.equal(
      codexInspText.includes("plain-sensitive-token-val"),
      false,
      "inspect_node 严禁泄露 externalAgent.env 敏感键名下的明文值",
    );
    const codexInsp = JSON.parse(codexInspText) as {
      externalAgent?: { protocol?: string; env?: Record<string, string> };
    };
    assert.equal(codexInsp.externalAgent?.protocol, "codex-jsonl");
    assert.equal(codexInsp.externalAgent?.env?.SAFE_REF, "secret://openai_main", "secret:// 引用应原样保留便于排障");
    assert.equal(codexInsp.externalAgent?.env?.CUSTOM_API_TOKEN, "[REDACTED]");
    assert.equal(codexInsp.externalAgent?.env?.NODE_ENV, "production");

    const codexCompactRaw = await inspectNode.execute(
      "i-codex-compact",
      { uid: "s1_codex", compact: true },
      undefined,
      undefined,
      {} as never,
    );
    const codexCompactText = (codexCompactRaw as { content: Array<{ text: string }> }).content[0]!.text;
    assert.equal(codexCompactText.includes(fakeOpenAiKey), false, "inspect_node(compact) 同样严禁泄露明文密钥");
    assert.equal(codexCompactText.includes("plain-sensitive-token-val"), false);

    const mcpInsp = parseToolText(
      await inspectNode.execute("i-mcp", { uid: "s1_mcp" }, undefined, undefined, {} as never),
    ) as { mcpToolNode?: { enabled?: boolean; serverId?: string; toolName?: string } };
    assert.equal(mcpInsp.mcpToolNode?.enabled, true);
    assert.equal(mcpInsp.mcpToolNode?.serverId, "docs");
    assert.equal(mcpInsp.mcpToolNode?.toolName, "search");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
