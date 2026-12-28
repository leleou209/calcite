/**
 * W24-2 画布落位与单跑辅助纯函数回归（永久防回归）。
 *
 * 覆盖两件真实撞墙点：
 * 1. 节点库连续点选「添加到画布」不得把节点叠成一摞，而是沿工作流方向顺序落位；
 * 2. 新图第一次点中间步骤「单跑」时，必达上游无留档必须被识别为需要连带上游，
 *    且判定语义必须与后端 `packages/archive/src/staleness.ts` 的 `run_single_node` 一致
 *    （只看直接必达入边；深上游缺留档不影响本次单跑）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readCanvasUnitSources } from "./support/read-sources.ts";
import type { EdgeDef, NodeInstance, Prefab, Primitive, SlotMeta, Topology } from "../types.ts";
import {
  activePlacementRects,
  computeSequentialPalettePoint,
  estimatePrefabPlacementSize,
  hasUnreadyRequiredUpstream,
} from "../lib/canvas-placement-ux.ts";

const NODE_W = 300;
const NODE_H = 190;

function node(uid: string, primitive: Primitive = "worker", extra: Partial<NodeInstance> = {}): NodeInstance {
  return { uid, primitive, overrides: {}, lifecycle: "active", execMode: "active", ...extra };
}

function edge(id: string, from: string, to: string, kind: EdgeDef["kind"] = "required", enabled = true): EdgeDef {
  return { id, from, to, kind, enabled };
}

function topology(nodes: NodeInstance[], edges: EdgeDef[]): Topology {
  return {
    schemaVersion: 2,
    id: "g",
    name: "G",
    profileTags: [],
    version: 1,
    maxLoopCount: 5,
    blackboard: {},
    nodes: Object.fromEntries(nodes.map((n) => [n.uid, n])),
    edges: Object.fromEntries(edges.map((e) => [e.id, e])),
  };
}

function slot(uid: string, latestEntry?: number, pinned = false): SlotMeta {
  return {
    nodeUid: uid,
    entryCount: latestEntry === undefined ? 0 : latestEntry,
    ...(latestEntry === undefined ? {} : { latestEntry }),
    ...(pinned ? { pin: { pinned: true, pinnedAt: 1 } } : {}),
  };
}

function overlaps(
  a: { x: number; y: number },
  b: { x: number; y: number },
): boolean {
  // 入参是节点中心点 → 换算成左上角包围盒后判断是否相交。
  return (
    Math.abs(a.x - b.x) < NODE_W && Math.abs(a.y - b.y) < NODE_H
  );
}

test("空画布：直接落在视口中心", () => {
  const center = { x: 480, y: 320 };
  assert.deepEqual(computeSequentialPalettePoint(center, []), center);
});

test("视口中心空闲：不偏移", () => {
  const center = { x: 900, y: 700 };
  const occupied = [{ x: 100, y: 100, w: NODE_W, h: NODE_H }];
  assert.deepEqual(computeSequentialPalettePoint(center, occupied), center);
});

test("视口中心已被占用：紧接已有节点右侧并排，不叠罗汉", () => {
  const center = { x: 480, y: 320 };
  const existing = { x: center.x - NODE_W / 2, y: center.y - NODE_H / 2, w: NODE_W, h: NODE_H };
  const point = computeSequentialPalettePoint(center, [existing]);
  assert.ok(point.x > center.x, "必须向右让位");
  assert.equal(point.y, existing.y + NODE_H / 2, "同一行并排，纵向不漂移");
  assert.equal(overlaps(point, center), false, "新节点不得与已有节点重叠");
});

test("连续点选：逐个右移，超过单行跨度后换到下一行且仍不重叠", () => {
  const center = { x: 60 + NODE_W / 2, y: 60 + NODE_H / 2 };
  const placed: Array<{ x: number; y: number; w: number; h: number }> = [];
  const centers: Array<{ x: number; y: number }> = [];
  for (let i = 0; i < 6; i++) {
    const point = computeSequentialPalettePoint(center, placed, { width: NODE_W, height: NODE_H });
    for (const prior of centers) {
      assert.equal(overlaps(point, prior), false, `第 ${i + 1} 个节点不得与之前任何节点重叠`);
    }
    centers.push(point);
    placed.push({ x: point.x - NODE_W / 2, y: point.y - NODE_H / 2, w: NODE_W, h: NODE_H });
  }
  assert.ok(centers.some((p) => p.y > centers[0]!.y), "超过单行跨度后必须换行");
});

test("同行最右节点已贴视口右缘：不得把新节点排到屏幕外，应换到下方空位", () => {
  const viewport = { left: 0, top: 0, right: 1400, bottom: 800 };
  const center = { x: 700, y: 400 };
  const occupied = [
    { x: 350, y: 300, w: NODE_W, h: NODE_H },
    { x: 700, y: 300, w: NODE_W, h: NODE_H },
    { x: 1200, y: 300, w: NODE_W, h: NODE_H },
  ];
  const point = computeSequentialPalettePoint(
    center,
    occupied,
    { width: NODE_W, height: NODE_H },
    viewport,
  );
  assert.ok(point.x - NODE_W / 2 >= viewport.left, "不得越过左边界");
  assert.ok(point.x + NODE_W / 2 <= viewport.right, `不得越过右边界，实际 ${point.x}`);
  assert.ok(point.y + NODE_H / 2 <= viewport.bottom, "不得越过下边界");
  assert.ok(point.y > center.y, "右侧放不下时应换到下一行");
  for (const rect of occupied) {
    assert.equal(
      overlaps(point, { x: rect.x + NODE_W / 2, y: rect.y + NODE_H / 2 }),
      false,
      "不得与已有节点重叠",
    );
  }
});

test("大图含离屏节点：落位锚定视口中心附近，绝不被最右节点甩到视野外", () => {
  const center = { x: 500, y: 400 };
  const occupied = [
    { x: center.x - NODE_W / 2, y: center.y - NODE_H / 2, w: NODE_W, h: NODE_H },
    // 同图但远在画布另一侧（例如用户平移到空白处继续搭建）
    { x: 5200, y: 180, w: NODE_W, h: NODE_H },
  ];
  const point = computeSequentialPalettePoint(center, occupied);
  assert.ok(
    Math.hypot(point.x - center.x, point.y - center.y) < 2 * NODE_W,
    `落位必须留在当前视野附近，实际 ${JSON.stringify(point)}`,
  );
});

// ── A4 click-to-add：真实尺寸 / archived 过滤 / 视口兜底 clamp ─────────

function makePrefab(id: string, primitive: Primitive, extra: Partial<Prefab> = {}): Prefab {
  return {
    id,
    name: id,
    description: "",
    category: primitive,
    icon: primitive,
    primitive,
    version: 1,
    defaults: {},
    builtin: false,
    ...extra,
  };
}

function fullRectOverlap(
  a: { x: number; y: number; w: number; h: number },
  b: { x: number; y: number; w: number; h: number },
): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

test("A4 archived 节点不参与落位锚定：连续添加不向已删除节点漂移", () => {
  const layout = {
    alive: { x: 450, y: 305, w: NODE_W, h: NODE_H },
    archived: { x: 900, y: 305, w: NODE_W, h: NODE_H },
  };
  const topologyNodes = { alive: {}, archived: { lifecycle: "archived" } };
  const rects = activePlacementRects(layout, topologyNodes);
  assert.deepEqual(rects, [{ x: 450, y: 305, w: NODE_W, h: NODE_H }]);

  const center = { x: 600, y: 400 };
  const filtered = computeSequentialPalettePoint(center, rects);
  const unfiltered = computeSequentialPalettePoint(center, Object.values(layout));
  assert.equal(filtered.x, 450 + NODE_W + 56 + NODE_W / 2, "应锚定到存活节点的右侧");
  assert.ok(
    filtered.x < unfiltered.x,
    `archived 节点不得把新节点拉向右远方（filtered=${filtered.x}, unfiltered=${unfiltered.x}）`,
  );
});

test("A4 fallback clamp 后完整矩形仍不重叠：沿用视口内钳制结果", () => {
  const size = { width: 300, height: 300 };
  const viewport = { left: 0, top: 0, right: 800, bottom: 600 };
  const center = { x: 400, y: 300 };
  const occupied = [{ x: 350, y: 250, w: 100, h: 100 }];
  const point = computeSequentialPalettePoint(center, occupied, size, viewport);
  const created = { x: point.x - size.width / 2, y: point.y - size.height / 2, w: size.width, h: size.height };
  assert.ok(created.x >= viewport.left + 24, `左缘越界：${JSON.stringify(created)}`);
  assert.ok(created.x + created.w <= viewport.right - 24, `右缘越界：${JSON.stringify(created)}`);
  assert.ok(created.y >= viewport.top + 24, `上缘越界：${JSON.stringify(created)}`);
  assert.ok(created.y + created.h <= viewport.bottom - 24, `下缘越界：${JSON.stringify(created)}`);
  assert.equal(fullRectOverlap(created, occupied[0]!), false, "不得与已有节点重叠");
});

test("A4 视口内无完整空位：返回视口外不重叠落点，绝不返回与 active 节点重叠的候选", () => {
  const size = { width: 500, height: 400 };
  const viewport = { left: 0, top: 0, right: 600, bottom: 500 };
  const center = { x: 300, y: 250 };
  const occupied = [{ x: 50, y: 50, w: 500, h: 400 }];
  const point = computeSequentialPalettePoint(center, occupied, size, viewport);
  const created = { x: point.x - size.width / 2, y: point.y - size.height / 2, w: size.width, h: size.height };
  assert.equal(fullRectOverlap(created, occupied[0]!), false, `绝不重叠：${JSON.stringify({ created })}`);
  // 视口内无空位时允许落到视口外，由 click-add 的 ensureVisible 最小平移带回视野。
  assert.ok(created.x !== undefined && created.y !== undefined);
});

test("A4 estimatePrefabPlacementSize：真实 presentation 尺寸优先，并沿 extends 继承链合并", () => {
  const wide = makePrefab("ws:wide-web", "source", {
    presentation: { w: 420, h: 250, shape: "card" },
  });
  assert.deepEqual(estimatePrefabPlacementSize(wide, { [wide.id]: wide }), { width: 420, height: 250 });

  const base = makePrefab("ws:base-web", "source", { presentation: { w: 400, h: 240, shape: "card" } });
  const child = makePrefab("ws:child-web", "source", { extendsPrefabId: base.id });
  assert.deepEqual(estimatePrefabPlacementSize(child, { [base.id]: base, [child.id]: child }), {
    width: 400,
    height: 240,
  });
});

test("A4 estimatePrefabPlacementSize：无展示尺寸时按语义默认尺寸（worker 280×192 / script 304×176）", () => {
  const worker = makePrefab("ws:worker", "worker");
  assert.deepEqual(estimatePrefabPlacementSize(worker, { [worker.id]: worker }), { width: 280, height: 192 });
  const script = makePrefab("ws:script", "script");
  assert.deepEqual(estimatePrefabPlacementSize(script, { [script.id]: script }), { width: 304, height: 176 });
});

test("A4 宽 prefab（420×250）在视口右缘附近 click-to-add：真实尺寸下必须完整留在视口内", () => {
  const wide = makePrefab("ws:wide-web", "source", { presentation: { w: 420, h: 250, shape: "card" } });
  const size = estimatePrefabPlacementSize(wide, { [wide.id]: wide });
  const viewport = { left: 0, top: 0, right: 1100, bottom: 980 };
  const center = { x: 550, y: 450 };
  const occupied = [{ x: 400, y: 355, w: NODE_W, h: NODE_H }];

  // 旧行为：空 nodeSize → 300×190 估算，把中心算到 (906,450)，真实 420 宽节点右缘 1116 越出视口。
  const legacy = computeSequentialPalettePoint(center, occupied, {}, viewport);
  assert.ok(
    legacy.x + size.width / 2 > viewport.right - 24,
    `旧估算必须被复现为越界（legacy=${JSON.stringify(legacy)}）`,
  );

  const point = computeSequentialPalettePoint(center, occupied, size, viewport);
  assert.ok(point.x - size.width / 2 >= viewport.left + 24, `左缘越界：${JSON.stringify(point)}`);
  assert.ok(point.x + size.width / 2 <= viewport.right - 24, `右缘越界：${JSON.stringify(point)}`);
  assert.ok(point.y - size.height / 2 >= viewport.top + 24, `上缘越界：${JSON.stringify(point)}`);
  assert.ok(point.y + size.height / 2 <= viewport.bottom - 24, `下缘越界：${JSON.stringify(point)}`);

  const x = point.x - size.width / 2;
  const y = point.y - size.height / 2;
  const rect = occupied[0]!;
  const overlapsOccupied =
    x < rect.x + rect.w + 24 && x + size.width + 24 > rect.x && y < rect.y + rect.h + 24 && y + size.height + 24 > rect.y;
  assert.equal(overlapsOccupied, false, "不得与已有节点重叠");
});

test("A4-3b 170% 视口 + 两个 340×250 网页资源 + 强制 fallback：完整矩形互不重叠且都在视口内", () => {
  const web = makePrefab("builtin:source-web", "source", {
    presentation: { w: 340, h: 250, shape: "card" },
  });
  const size = estimatePrefabPlacementSize(web, { [web.id]: web });
  // 170% 缩放下的画布坐标系：视口收紧到 1340×500，第三个卡已无法继续向右排（强制 fallback）。
  const viewport = { left: 0, top: 0, right: 1340, bottom: 500 };
  const center = { x: 648, y: 250 };
  const output = { x: 540.67, y: 100, w: 360, h: 288 };
  const web1 = { x: 957, y: 100, w: 340, h: 250 };
  const point = computeSequentialPalettePoint(center, [output, web1], size, viewport);
  const created = { x: point.x - size.width / 2, y: point.y - size.height / 2, w: size.width, h: size.height };

  assert.equal(fullRectOverlap(created, web1), false, `不得与网页资源1重叠：${JSON.stringify({ created, web1 })}`);
  assert.equal(fullRectOverlap(created, output), false, "不得与产物输出重叠");
  for (const rect of [created, web1]) {
    assert.ok(rect.x >= viewport.left + 16, `左缘不足 16px：${JSON.stringify(rect)}`);
    assert.ok(rect.y >= viewport.top + 16, `上缘不足 16px：${JSON.stringify(rect)}`);
    assert.ok(rect.x + rect.w <= viewport.right - 16, `右缘不足 16px：${JSON.stringify(rect)}`);
    assert.ok(rect.y + rect.h <= viewport.bottom - 16, `下缘不足 16px：${JSON.stringify(rect)}`);
  }
});

test("A2 静态契约：<ReactFlow> 不得再声明无条件 fitView / fitViewOptions（避免排队到首节点初始化顶到 108%）", () => {
  const source = readCanvasUnitSources();
  assert.doesNotMatch(source, /^\s*fitView\s*$/m);
  assert.doesNotMatch(source, /fitViewOptions=/);
  // 切图仍保留既有自动适配；「适配视图」按钮/快捷键走 fitCanvasView。
  assert.match(source, /\[topology\.id\]/);
  assert.match(source, /fitCanvasViewRef\.current\(\{ duration: 0 \}\)/);
});

test("A4 静态契约：click-to-add 全部走真实 prefab 尺寸 + archived 过滤 + 创建后可见性兜底", () => {
  const source = readCanvasUnitSources();
  assert.match(source, /activePlacementRects\(activeLayoutNodes, activeTopologyRef\.current\.nodes\)/);
  assert.match(source, /estimatePrefabPlacementSize\(prefab, prefabsByIdRef\.current\)/);
  assert.doesNotMatch(source, /computeSequentialPalettePoint\(center, Object\.values\(activeLayoutNodes\), \{\}, viewportBounds\)/);
  assert.ok(
    (source.match(/viewportCenterPoint\(placementSize\)/g) ?? []).length >= 3,
    "addPrefab / 键盘命令面板 / pendingPlacePrefab 等 click-to-add 必须传真实尺寸",
  );
  assert.ok(
    (source.match(/ensureClickAddedNodeVisible\(uid, placementSize\)/g) ?? []).length >= 3,
    "click-to-add 成功后必须做可见性兜底",
  );
  assert.match(source, /setCenter\([\s\S]{0,120}?zoom:\s*getZoom\(\)/);
});

test("P2 sink 重新产出启用条件：直接必达上游有留档/ Pin 才允许 run_single_node", () => {
  const topo = topology(
    [node("script", "script"), node("agent", "worker"), node("sink", "sink")],
    [edge("e1", "script", "agent"), edge("e2", "agent", "sink")],
  );
  // G3 前置状态：更深上游 script 有留档，但直接上游 agent 未产出 → 「重新产出」必须禁用。
  assert.equal(hasUnreadyRequiredUpstream("sink", topo, { script: slot("script", 1) }), true);
  // 直接上游 agent 已有留档 → 允许只重跑 sink（复用上游，不触发模型调用）。
  assert.equal(hasUnreadyRequiredUpstream("sink", topo, { agent: slot("agent", 2) }), false);
  // Pin 同样视为就绪。
  assert.equal(hasUnreadyRequiredUpstream("sink", topo, { agent: slot("agent", undefined, true) }), false);
});

test("必达上游无留档：判定为需要连带运行", () => {
  const topo = topology([node("a"), node("b")], [edge("e1", "a", "b")]);
  assert.equal(hasUnreadyRequiredUpstream("b", topo, {}), true);
});

test("必达上游已有留档或已 Pin：沿用单跑", () => {
  const topo = topology([node("a"), node("b")], [edge("e1", "a", "b")]);
  assert.equal(hasUnreadyRequiredUpstream("b", topo, { a: slot("a", 1) }), false);
  assert.equal(hasUnreadyRequiredUpstream("b", topo, { a: slot("a", undefined, true) }), false);
});

test("optional / reject / error 边与禁用边不算必达前置", () => {
  const topo = topology(
    [node("o"), node("r"), node("x"), node("b")],
    [
      edge("e1", "o", "b", "optional"),
      edge("e2", "r", "b", "reject"),
      edge("e3", "x", "b", "error"),
      edge("e4", "o", "b", "required", false),
    ],
  );
  assert.equal(hasUnreadyRequiredUpstream("b", topo, {}), false);
});

test("conditional 边与 required 一样参与 barrier 判定", () => {
  const topo = topology([node("a"), node("b")], [edge("e1", "a", "b", "conditional")]);
  assert.equal(hasUnreadyRequiredUpstream("b", topo, {}), true);
});

test("静音 / 归档上游不阻塞单跑", () => {
  const muted = topology([node("a", "worker", { execMode: "mute" }), node("b")], [edge("e1", "a", "b")]);
  assert.equal(hasUnreadyRequiredUpstream("b", muted, {}), false);
  const archived = topology([node("a", "worker", { lifecycle: "archived" }), node("b")], [edge("e1", "a", "b")]);
  assert.equal(hasUnreadyRequiredUpstream("b", archived, {}), false);
});

test("只有更深上游缺留档：不得误升级整图运行（与后端单跑语义对齐）", () => {
  // c → b → a；b 已有留档，单跑 a 只需要复用 b，后端不会报 missing_upstream_slot。
  const topo = topology(
    [node("c"), node("b"), node("a")],
    [edge("e1", "c", "b"), edge("e2", "b", "a")],
  );
  assert.equal(hasUnreadyRequiredUpstream("a", topo, { b: slot("b", 2) }), false);
});

test("目标节点不存在或拓扑缺失：安全返回 false", () => {
  assert.equal(hasUnreadyRequiredUpstream("nope", topology([node("a")], []), {}), false);
  assert.equal(hasUnreadyRequiredUpstream("a", null, {}), false);
});