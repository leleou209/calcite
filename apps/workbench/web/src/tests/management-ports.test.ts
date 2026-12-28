import { test } from "node:test";
import assert from "node:assert/strict";
import type { NodeInstance } from "../types.ts";
import {
  handlesForNode,
  resolveEdgeSourceHandle,
  resolveEdgeTargetHandle,
} from "../lib/flow-graph.ts";

function managementNode(role: "assistant" | "commander"): NodeInstance {
  return {
    uid: role,
    primitive: "worker",
    lifecycle: "active",
    execMode: "active",
    overrides: { authority: { role } },
  };
}

test("管理位不预置固定槽位，也没有通用 reject 端口", () => {
  for (const role of ["commander", "assistant"] as const) {
    const handles = handlesForNode(managementNode(role), "worker", undefined, { authorityRole: role });
    assert.deepEqual(handles.targets.map((handle) => handle.id), ["in"]);
    assert.deepEqual(handles.sources.map((handle) => handle.id), ["required"]);
    assert.ok(!handles.sources.some((handle) => handle.role === "reject"));
  }
});

test("旧 in/required 边仍可解析；表面动态接触点由已有边生成", () => {
  const node = managementNode("commander");
  assert.equal(resolveEdgeTargetHandle(node, "worker", undefined, "in", { authorityRole: "commander" }), "in");
  assert.equal(
    resolveEdgeSourceHandle({ from: "commander", fromPort: "required", kind: "required" }, node, "worker", undefined, {
      authorityRole: "commander",
    }),
    "required",
  );
  // 连线拖到球面时使用的临时 target handle 不在预置端口表中，落到内部入口，随后由 buildFlowGraph 重写为动态接触点。
  assert.equal(
    resolveEdgeTargetHandle(node, "worker", undefined, "mgmt_surface_target", { authorityRole: "commander" }),
    "in",
  );
});

test("没有管理角色的普通 worker 不受影响", () => {
  const worker: NodeInstance = {
    uid: "w",
    primitive: "worker",
    lifecycle: "active",
    execMode: "active",
    overrides: {},
  };
  const handles = handlesForNode(worker, "worker");
  assert.deepEqual(handles.targets.map((handle) => handle.id), ["in"]);
  assert.deepEqual(handles.sources.map((handle) => handle.id), ["required", "error"]);
});