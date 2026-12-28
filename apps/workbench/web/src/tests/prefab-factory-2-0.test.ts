/**
 * Prefab Factory 2.0 & 分体桥接轨翼（Bridged Modular Wing-Rails）核心单测。
 *
 * 覆盖：
 * 1. 分体桥接（默认 `railStyle: "bridged"`）与一体焊接（`railStyle: "welded"`）双样式编译、6px 桥接暗示、90°/270° 水平轨翼；
 * 2. 滚轮省略窗口修复（`scroll=0→1` 必露新槽、`visibleCap===2` 零重叠）；
 * 3. 多边形编辑器修复（`blueprintToPolygon` 吃真实编译顶点、增删点保端口世界坐标、自交检测）；
 * 4. 80 步事务撤销重做栈（连续拖拽合单步、空操作不入栈、取消拖拽连自动派生一起回滚）；
 * 5. 预制室自动分层排布（`autoArrangeChamberNodes` 8px 对齐、零重叠）与多字段模糊检索。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  blueprintToPolygon,
  clampShoulderDrop,
  compileNodeGeometry,
  createWeldedCartridgeBlueprint,
  DEFAULT_WELDED_SHOULDER_DROP,
  hasSelfIntersection,
  insertVertexOnEdge,
  removeVertexFromPolygon,
  type RuntimeSocketSpec,
} from "../units/node/geometry/index.ts";
import {
  ASSET_KIND_META,
  addInternalNodeToChamberPrefab,
  autoArrangeChamberNodes,
  createBlankChamberPrefabDraft,
  createBlankNodePrefabDraft,
  createVariantDraftFromPrefab,
  validatePrefabDraftForSave,
} from "../lib/prefab-factory-logic.ts";
import {
  createPrefabDraftHistoryController,
  matchesPrefabLibraryQuery,
  movePortAcrossSides,
  reorderPortsToIndex,
} from "../units/prefab-factory/usePrefabDraftHistory.ts";

test("PF2-1 默认分体桥接轨翼（Bridged）：6px 独立空隙、耦合桥托 + 端口微型总线短针，且支持一键切回一体焊接", () => {
  const bp = createWeldedCartridgeBlueprint({ bodyWidth: 236, bodyHeight: 156 });
  assert.equal(DEFAULT_WELDED_SHOULDER_DROP, 56);
  assert.equal(clampShoulderDrop(500, 156), 92);

  const sockets: RuntimeSocketSpec[] = [
    { portId: "in_1", direction: "in", dataType: "text", label: "主输入" },
    { portId: "in_2", direction: "in", dataType: "image", label: "参考图" },
    { portId: "out_1", direction: "out", dataType: "json", label: "输出" },
  ];

  const bridged = compileNodeGeometry(bp, { sockets });
  assert.equal(bridged.mode, "welded");
  assert.equal(bridged.weldedBody?.railStyle, "bridged");
  assert.equal(bridged.weldedBody?.railGap, 6);
  assert.ok(bridged.weldedBody?.bodyOutlinePath.length, "分体桥接应提供独立中心主体圆角轮廓");
  assert.ok(bridged.weldedBody?.leftRailOutlinePath?.length, "有输入端口时应生成独立左输入轨翼轮廓");
  assert.ok(bridged.weldedBody?.rightRailOutlinePath?.length, "有输出端口时应生成独立右输出轨翼轮廓");

  const bridges = bridged.weldedBody?.bridges ?? [];
  assert.ok(bridges.some((b) => b.side === "left" && b.kind === "brace"), "左轨间隙应有结构耦合桥托");
  assert.ok(bridges.some((b) => b.side === "right" && b.kind === "brace"), "右轨间隙应有结构耦合桥托");
  const pins = bridges.filter((b) => b.kind === "pin");
  assert.equal(pins.length, 3, "3 个活跃端口应各自生成 1 条微型总线短针连接主卡");

  // 校验右轨端口中心 X 严格对齐 totalWidth - rightRailW/2
  const rightRailW = bridged.weldedBody!.rightRailWidth;
  const outSock = bridged.sockets.find((s) => s.portId === "out_1")!;
  assert.equal(outSock.x, bridged.width - rightRailW / 2);

  // 一键切为一体焊接（welded）时 railGap 归零且不生分体桥针
  const weldedBp = createWeldedCartridgeBlueprint({
    bodyWidth: 236,
    bodyHeight: 156,
    railStyle: "welded",
  });
  const welded = compileNodeGeometry(weldedBp, { sockets });
  assert.equal(welded.weldedBody?.railStyle, "welded");
  assert.equal(welded.weldedBody?.railGap, 0);
  assert.equal((welded.weldedBody?.bridges ?? []).length, 0);
  assert.equal(welded.width, bridged.width - 12, "焊接态比双侧分体桥接窄 2*6px 空隙");
});

test("PF2-2 90°/270° 旋转水平桥接轨翼 & shoulderDrop===0 仍保留可拉回肩部边", () => {
  const flatTopBp = createWeldedCartridgeBlueprint({
    bodyWidth: 236,
    bodyHeight: 156,
    shoulderDrop: 0,
  });
  const sockets: RuntimeSocketSpec[] = [
    { portId: "in_1", direction: "in", dataType: "text" },
    { portId: "out_1", direction: "out", dataType: "text" },
  ];
  const flatCompiled = compileNodeGeometry(flatTopBp, { sockets });
  assert.ok(
    flatCompiled.edges.some((e) => e.role === "shoulder-left") &&
      flatCompiled.edges.some((e) => e.role === "shoulder-right"),
    "shoulderDrop 拖到 0 时仍应保留 shoulder-left / shoulder-right 边以便拉回",
  );

  const rotated90 = compileNodeGeometry(flatTopBp, { orientation: 90, sockets });
  assert.ok((rotated90.weldedBody?.topRailHeight ?? 0) > 0, "90° 应编译顶部水平输入轨");
  assert.ok((rotated90.weldedBody?.bottomRailHeight ?? 0) > 0, "90° 应编译底部水平输出轨");
  assert.ok(rotated90.weldedBody?.topRailOutlinePath && rotated90.weldedBody?.bottomRailOutlinePath);
});

test("PF2-3 滚轮窗口边界矩阵：visibleCap=2 零重叠 & 每次步进必露出新端口", () => {
  const sockets6: RuntimeSocketSpec[] = Array.from({ length: 6 }, (_, i) => ({
    portId: `in_${i + 1}`,
    direction: "in",
    dataType: "text",
  }));

  // visibleCap = 2：绝不允许真实端口与 ellipsis 槽落在同一个 slotIdx
  const bpCap2 = createWeldedCartridgeBlueprint({
    overflowMode: "scroll",
    maxVisibleSlots: 2,
    bodyHeight: 120,
    shoulderDrop: 40,
  });
  for (let scroll = 0; scroll <= 5; scroll += 1) {
    const c = compileNodeGeometry(bpCap2, { railScroll: { in: scroll }, sockets: sockets6 });
    const rail = c.rails!.find((r) => r.direction === "in")!;
    const visPorts = c.sockets.filter((s) => s.direction === "in" && !s.dockedTo);
    const yCoords = [...visPorts.map((s) => Math.round(s.y)), ...rail.dockTiles.map((d) => Math.round(d.cy))];
    assert.equal(new Set(yCoords).size, yCoords.length, `visibleCap=2, scroll=${scroll} 不得出现槽位重叠`);
  }

  // visibleCap = 4：scroll=0 -> scroll=1 必须揭示出新的可见端口（不能原地踏步）
  const bpCap4 = createWeldedCartridgeBlueprint({
    overflowMode: "scroll",
    maxVisibleSlots: 4,
    bodyHeight: 200,
    shoulderDrop: 40,
  });
  const s0 = compileNodeGeometry(bpCap4, { railScroll: { in: 0 }, sockets: sockets6 });
  const s1 = compileNodeGeometry(bpCap4, { railScroll: { in: 1 }, sockets: sockets6 });
  const vis0 = s0.sockets.filter((s) => s.direction === "in" && !s.dockedTo).map((s) => s.portId);
  const vis1 = s1.sockets.filter((s) => s.direction === "in" && !s.dockedTo).map((s) => s.portId);
  assert.ok(
    vis1.some((id) => !vis0.includes(id)),
    `scroll=0(${vis0.join(",")}) -> scroll=1(${vis1.join(",")}) 必须露出新端口`,
  );
});

test("PF2-4 多边形编辑安全网：blueprintToPolygon 保真、增删点保端口不跳、hasSelfIntersection 拦蝴蝶结", () => {
  const bp = createWeldedCartridgeBlueprint({ bodyWidth: 236, bodyHeight: 156 });
  const compiled = compileNodeGeometry(bp, {
    sockets: [{ portId: "out_1", direction: "out", dataType: "text" }],
  });
  const poly = blueprintToPolygon(bp, undefined, undefined, compiled.vertices);
  assert.equal(poly.mode, "polygon");
  assert.ok((poly.vertices?.length ?? 0) >= 4);

  // 加点 & 删点保持端口世界坐标锚点不飞边
  const withAnchor = {
    ...poly,
    socketAnchors: [{ portId: "out_1", direction: "out" as const, side: "right" as const, edgeIndex: 1, t: 0.5 }],
  };
  const split = insertVertexOnEdge(withAnchor, 1, 5, 2.5, 0.5);
  assert.ok(split.blueprint.socketAnchors?.some((a) => a.portId === "out_1"), "拆分边后端口锚点应保留并重投影");
  const removed = removeVertexFromPolygon(split.blueprint, 0);
  assert.ok(removed.socketAnchors?.some((a) => a.portId === "out_1"), "删除顶点后端口锚点应按世界坐标重投影至新边表");

  // 自交检测
  assert.equal(
    hasSelfIntersection([
      { x: 0, y: 0 },
      { x: 4, y: 4 },
      { x: 4, y: 0 },
      { x: 0, y: 4 },
    ]),
    true,
    "蝴蝶结交叉多边形必须被识别为自交",
  );
  assert.equal(
    hasSelfIntersection([
      { x: 0, y: 0 },
      { x: 4, y: 0 },
      { x: 4, y: 4 },
      { x: 0, y: 4 },
    ]),
    false,
    "正常凸矩形不应误报自交",
  );
});

test("PF2-5 80 步事务撤销重做栈：拖拽合单步、无变化不入栈、取消拖拽回滚自动派生、端口跨轨/重排", () => {
  const builtin = {
    ...createBlankNodePrefabDraft("agent", { name: "系统示例" }),
    id: "builtin:demo",
    builtin: true,
  };
  let cur: import("../types.ts").Prefab = structuredClone(builtin);
  const ctrl = createPrefabDraftHistoryController(() => cur, 80);

  // 1. 模拟自动派生拖拽事务 -> 取消（Esc）应完整回退到原内置件
  const forked = createVariantDraftFromPrefab(builtin, ["builtin:demo"], { customSuffix: "Custom" });
  assert.ok(forked.name.includes("Custom"), "英文派生后缀应本地化");
  ctrl.beginTransaction(builtin, false, true);
  cur = forked;
  const aborted = ctrl.abortTransaction();
  assert.ok(aborted);
  assert.equal(aborted.revertedFork, true);
  assert.equal(aborted.restoreDraft.id, "builtin:demo");
  assert.equal(ctrl.getSummary().canUndo, false);

  // 2. 连续拖拽提交只占 1 条历史
  cur = structuredClone(forked);
  ctrl.beginTransaction(cur, false, false);
  cur = { ...cur, name: "拖拽态 1" };
  cur = { ...cur, name: "拖拽终态" };
  assert.equal(ctrl.commitTransaction(cur), true);
  assert.equal(ctrl.getSummary().historyCount, 1);

  // 无变化提交不入栈
  ctrl.beginTransaction(cur, true, false);
  assert.equal(ctrl.commitTransaction(cur), false);
  assert.equal(ctrl.getSummary().historyCount, 1);

  // Undo / Redo 往返
  const undone = ctrl.undo(cur);
  assert.ok(undone);
  assert.equal(undone.name, forked.name);
  cur = undone;
  const redone = ctrl.redo(cur);
  assert.ok(redone);
  assert.equal(redone.name, "拖拽终态");

  // 端口重排与跨轨移动
  const reordered = reorderPortsToIndex(
    "in",
    {
      inputs: [
        { id: "a", label: "A", dataType: "text" },
        { id: "b", label: "B", dataType: "image" },
        { id: "c", label: "C", dataType: "json" },
      ],
      outputs: [],
    },
    2,
    0,
  );
  assert.ok(reordered);
  assert.deepEqual((reordered.inputs ?? []).map((p) => p.id), ["c", "a", "b"]);

  const moved = movePortAcrossSides(
    "in",
    "in_1",
    {
      inputs: [{ id: "in_1", label: "输入1", dataType: "text", role: "required" }],
      outputs: [{ id: "out_1", label: "输出1", dataType: "json", role: "normal" }],
    },
    "node",
  );
  assert.ok(moved);
  assert.equal((moved.nextPorts.inputs ?? []).length, 0);
  assert.equal((moved.nextPorts.outputs ?? []).length, 2);
});

test("PF2-6 预制室自动分层排布（8px 网格零重叠）与多字段资产库检索", () => {
  let chamber = createBlankChamberPrefabDraft({ name: "多轮精修室" });
  const worker = createBlankNodePrefabDraft("agent", { name: "起草员" });
  const r1 = addInternalNodeToChamberPrefab(chamber, worker);
  chamber = r1.prefab;
  const r2 = addInternalNodeToChamberPrefab(chamber, worker);
  chamber = r2.prefab;
  const r3 = addInternalNodeToChamberPrefab(chamber, worker);
  chamber = r3.prefab;

  const arranged = autoArrangeChamberNodes(chamber);
  const layoutNodes = Object.entries(arranged.defaults.subgraph!.inlineLayout!.nodes);
  assert.ok(layoutNodes.length >= 5);
  for (const [, box] of layoutNodes) {
    assert.equal(box.x % 8, 0, "排布后 X 须对齐 8px 网格");
    assert.equal(box.y % 8, 0, "排布后 Y 须对齐 8px 网格");
  }
  for (let i = 0; i < layoutNodes.length; i += 1) {
    for (let j = i + 1; j < layoutNodes.length; j += 1) {
      const a = layoutNodes[i]![1];
      const b = layoutNodes[j]![1];
      const overlap = a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
      assert.equal(overlap, false, `${layoutNodes[i]![0]} 与 ${layoutNodes[j]![0]} 不应重叠`);
    }
  }

  // 多字段模糊检索（ID / 标签 / 节点大类）
  const tagged = {
    ...worker,
    id: "ws:poster-maker",
    annotation: { tags: ["海报", "branding"] },
  };
  assert.equal(matchesPrefabLibraryQuery(tagged, "poster-maker", "zh-CN"), true);
  assert.equal(matchesPrefabLibraryQuery(tagged, "branding", "zh-CN"), true);
  assert.equal(matchesPrefabLibraryQuery(tagged, "agent", "zh-CN"), true);
});

test("UX2-A 预制件工厂规范术语对齐：内置预制件 / 内联子流程 / 子流程（保留内部 chamber 判别值）", () => {
  assert.equal(ASSET_KIND_META.chamber.label, "内联子流程");
  assert.equal(ASSET_KIND_META.chamber.shortLabel, "子流程");
  assert.equal(ASSET_KIND_META.pack.shortLabel, "节点包");

  const blankSubflow = createBlankChamberPrefabDraft();
  assert.equal(blankSubflow.assetKind, "chamber");
  assert.equal(blankSubflow.name, "自定义子流程");

  const builtin = {
    ...createBlankNodePrefabDraft("agent", { name: "内置示例" }),
    id: "builtin:ux2-test",
    builtin: true,
  };
  const err = validatePrefabDraftForSave(builtin);
  assert.ok(err && err.includes("内置预制件"), `内置预制件校验提示应使用规范术语，实际：${err}`);
});
