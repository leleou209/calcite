import test from "node:test";
import assert from "node:assert/strict";
import { computeEdgeGeometry, flowEdgeRenderType } from "../lib/edge-routing.ts";
import type { EdgeDef, LayoutEntry } from "../types.ts";

function box(x: number, y: number, w = 184, h = 92): LayoutEntry {
  return { x, y, w, h };
}

test("前向边使用水平端口切线 S 曲线（不斜穿节点）", () => {
  const boxes: Record<string, LayoutEntry> = {
    a: box(100, 100),
    b: box(420, 260),
  };
  const e: EdgeDef = { id: "e1", from: "a", to: "b", kind: "required", enabled: true };
  const geo = computeEdgeGeometry(e, [e], (uid) => boxes[uid]!);
  assert.equal(geo.routedOutside, false);
  // M284 146 C... 146 ... 306 420 306 -> 控制点 Y 应等于两端端口 Y
  assert.match(geo.d, /^M284 146 C[0-9.-]+ 146 [0-9.-]+ 306 420 306$/);
});

test("REJECT 反向回流边采用外绕平滑双贝塞尔，标签位于两节点外侧且不穿脸", () => {
  const boxes: Record<string, LayoutEntry> = {
    eng: box(240, 260),
    insp: box(520, 100),
  };
  const fwd: EdgeDef = { id: "e1", from: "eng", to: "insp", kind: "required", enabled: true };
  const rej: EdgeDef = { id: "e2", from: "insp", to: "eng", kind: "reject", label: "REJECT 回流", enabled: true };
  const gFwd = computeEdgeGeometry(fwd, [fwd, rej], (uid) => boxes[uid]!);
  const gRej = computeEdgeGeometry(rej, [fwd, rej], (uid) => boxes[uid]!);
  assert.equal(gRej.routedOutside, true);
  // REJECT 标签应位于两卡片上方外侧（y < insp.y），与前向边标签完全分离
  assert.ok(gRej.ly < boxes.insp!.y, `REJECT 顶点 y=${gRej.ly} 应在卡片上方 (< ${boxes.insp!.y})`);
  assert.ok(Math.abs(gRej.ly - gFwd.ly) > 60, "双向边标签必须明显分离");
});

test("目标在正下方且存在垂直走廊时，从两行中间空隙平滑折回而不穿节点", () => {
  const boxes: Record<string, LayoutEntry> = {
    insp: box(520, 40),
    sink: box(420, 340),
  };
  const e: EdgeDef = { id: "e3", from: "insp", to: "sink", kind: "required", enabled: true };
  const geo = computeEdgeGeometry(e, [e], (uid) => boxes[uid]!);
  assert.equal(geo.routedOutside, true);
  assert.ok(geo.ly > boxes.insp!.y + boxes.insp!.h && geo.ly < boxes.sink!.y, `走廊顶点 y=${geo.ly} 应在两卡片之间`);
});

test("负象限世界坐标下的节点连线同样精确路由", () => {
  const boxes: Record<string, LayoutEntry> = {
    a: box(-600, -320),
    b: box(-240, -160),
  };
  const e: EdgeDef = { id: "e4", from: "a", to: "b", kind: "required", enabled: true };
  const geo = computeEdgeGeometry(e, [e], (uid) => boxes[uid]!);
  assert.equal(geo.routedOutside, false);
  assert.ok(geo.lx < 0 && geo.ly < 0);
});

test("治理关系渲染类型不会被默认 bezier 覆盖；reject 回流仍优先", () => {
  assert.equal(flowEdgeRenderType("required", "management"), "management");
  assert.equal(flowEdgeRenderType("required", "bezier"), "bezier");
  assert.equal(flowEdgeRenderType(undefined, "management"), "management");
  assert.equal(flowEdgeRenderType("reject", "management"), "rejectLoop");
});
