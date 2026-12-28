/**
 * E08 增量建图死锁回归（P0-a）：
 * 治理提交（带 trusted 锁内复核）若本批新建 judge/inspector 却没有启用入边，
 * 必须整批拒绝且图保持不变；同批 wire 入边则允许提交。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GraphEditor, GraphPackageStore } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import type { GraphOp } from "@calcite/contract";

function env() {
  const ws = mkdtempSync(join(tmpdir(), "calcite-judge-wire-"));
  const prefabs = new PrefabRegistry({ workspaceDir: ws });
  prefabs.loadAll();
  const store = new GraphPackageStore(ws);
  const editor = new GraphEditor({ store, prefabs, now: () => 1_700_000_000_000 });
  return { ws, store, editor, cleanup: () => rmSync(ws, { recursive: true, force: true }) };
}

const trusted = (): void => undefined;

test("治理批次 create judge 无入边：422 拒绝且图不变", async () => {
  const e = env();
  try {
    const ops: GraphOp[] = [
      { op: "instantiate_prefab", uid: "j", prefabId: "builtin:inspector" },
    ];
    const result = await e.editor.apply("g", {
      baseVersion: 0,
      idempotencyKey: "judge-only",
      ops,
    }, trusted);
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, 422);
    assert.ok(result.diagnostics.some((diag) =>
      diag.code === "E08_judge_no_input" && diag.severity === "error" &&
      diag.message.includes("同批 wire 入边")), JSON.stringify(result.diagnostics));
    assert.equal(e.store.loadTopology("g"), undefined, "拒绝后不得落任何图版本");
  } finally {
    e.cleanup();
  }
});

test("治理批次 create judge 且同批 wire 入边：允许提交", async () => {
  const e = env();
  try {
    const ops: GraphOp[] = [
      { op: "instantiate_prefab", uid: "src", prefabId: "builtin:source-task" },
      { op: "instantiate_prefab", uid: "j", prefabId: "builtin:inspector" },
      { op: "add_edge", edge: {
        id: "e_src_j", from: "src", to: "j", fromPort: "required", toPort: "in",
        kind: "required", enabled: true,
      } },
    ];
    const result = await e.editor.apply("g", {
      baseVersion: 0,
      idempotencyKey: "judge-wired",
      ops,
    }, trusted);
    assert.equal(result.ok, true, result.ok ? "" : result.message);
    const graph = e.store.loadTopology("g")!;
    assert.equal(graph.nodes.j?.primitive, "judge");
    assert.equal(graph.edges.e_src_j?.enabled, true);
  } finally {
    e.cleanup();
  }
});

test("非治理提交（无 trusted）保留编辑期先放 judge 后连边的能力", async () => {
  const e = env();
  try {
    const result = await e.editor.apply("g", {
      baseVersion: 0,
      idempotencyKey: "canvas-judge",
      ops: [{ op: "instantiate_prefab", uid: "j", prefabId: "builtin:inspector" }],
    });
    assert.equal(result.ok, true, result.ok ? "" : result.message);
    assert.equal(e.store.loadTopology("g")!.nodes.j?.primitive, "judge");
  } finally {
    e.cleanup();
  }
});
