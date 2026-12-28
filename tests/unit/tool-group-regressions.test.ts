/**
 * 工具组可用性回归（2026-12-07 · 自进化工作区实机反馈）。
 *
 * 背景：助手的 list_prefabs 返回名称被按字节切裂（「Excalidraw 」「文档 / 数」）、
 * oneLineDesc 恒为空；工具卡片直接回吐 raw JSON。本测试固化两项修复：
 * 1) compactPrefab 按码点截断 + 240 字节预算，保证描述非空；
 * 2) summarizeToolResult 输出语义化摘要而非 JSON 片段。
 *
 * —— 小P
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PrefabRegistry } from "@calcite/prefab";
import { sliceTextLines, createAssistantInspectPorts } from "@calcite/daemon";
import { compactPrefab, PREFAB_ENTRY_BUDGET_BYTES } from "@calcite/copilot";
import { summarizeToolResult } from "@calcite/copilot";

function wrap(payload: unknown): { content: { type: "text"; text: string }[]; details: {} } {
  return { content: [{ type: "text", text: JSON.stringify(payload) }], details: {} };
}

test("compactPrefab：中文/emoji 名称不切裂、描述非空、单条 ≤240 字节", () => {
  const dir = mkdtempSync(join(tmpdir(), "calcite-toolgroup-"));
  try {
    const registry = new PrefabRegistry({ workspaceDir: dir });
    const entries = registry.list().map(compactPrefab);
    assert.ok(entries.length >= 26, `内置预制件应 ≥26 个，实际 ${entries.length}`);
    for (const entry of entries) {
      assert.ok(
        Buffer.byteLength(JSON.stringify(entry), "utf8") <= PREFAB_ENTRY_BUDGET_BYTES,
        `单条预制件 JSON 超预算：${entry.id}`,
      );
      assert.ok(!entry.name.includes("\uFFFD"), `名称出现替换字符：${entry.id} → ${entry.name}`);
      assert.ok(!/\s$/.test(entry.name), `名称尾部残留空格：${entry.id} → ${entry.name}`);
      assert.ok(entry.oneLineDesc.length > 0, `一句话描述为空：${entry.id}`);
    }
    const board = entries.find((e) => e.id === "builtin:source-board");
    assert.equal(board?.name, "Excalidraw 画板", "名称应按码点完整保留");
    const doc = entries.find((e) => e.id === "builtin:source-document");
    assert.ok(doc?.name.includes("文档"), `文档类预制件名称残缺：${doc?.name}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("summarizeToolResult：按工具语义给出人读摘要，不回吐 raw JSON", () => {
  assert.equal(summarizeToolResult("list_prefabs", wrap(new Array(26).fill({}))), "26 个预制件");
  assert.equal(summarizeToolResult("list_runs", wrap([])), "0 次运行");
  assert.equal(
    summarizeToolResult("inspect_node", wrap({ uid: "n_plan", prefabId: "builtin:planner" })),
    "n_plan · builtin:planner",
  );
  assert.equal(
    summarizeToolResult("validate_ops", wrap({ ok: true, errors: [], warnings: [{}, {}] })),
    "校验通过 · 0 error / 2 warning",
  );
  assert.equal(
    summarizeToolResult("read_workspace_file", wrap({ totalLines: 301, startLine: 1, endLine: 301 })),
    "第 1-301 / 301 行",
  );
  assert.equal(
    summarizeToolResult("read_workspace_file", wrap({ totalLines: 301, startLine: 9000, endLine: 9000, outOfRange: true })),
    "行号越界 · 共 301 行",
  );
  assert.equal(
    summarizeToolResult("list_workspace_graphs", wrap([{ graphId: "g", version: 2, nodeCount: 11, edgeCount: 14 }])),
    "g · v2 · 11 节点",
  );
  assert.equal(summarizeToolResult("browse_directory", wrap({ entries: [1, 2, 3] })), "3 项");
  assert.equal(summarizeToolResult("list_mounts", wrap({ mounts: [{}, {}] })), "2 个挂载");
  assert.equal(summarizeToolResult("list_configured_models", wrap(new Array(33).fill({}))), "33 个已配模型");
  assert.equal(summarizeToolResult("read_project_context", wrap({ exists: false, file: "environment.md" })), "文件不存在");
  assert.equal(
    summarizeToolResult("inspect_acceptance", wrap({ ok: true, passed: ["a"], failed: [] })),
    "验收通过 · 1 通过 / 0 未通过",
  );
  const err = summarizeToolResult(
    "inspect_node",
    { content: [{ type: "text", text: "ERROR: 节点不存在：nope" }], details: {} },
    true,
  );
  assert.equal(err, "错误：节点不存在：nope");
  assert.ok(!summarizeToolResult("validate_ops", wrap({ ok: true })).includes('"content"'), "不得回吐 raw JSON");
  assert.equal(
    summarizeToolResult("custom_tool", { content: [{ type: "text", text: "第一行\n第二行" }], details: {} }),
    "第一行 第二行",
  );
});

test("sliceTextLines：越界分支对称（start 越界空内容、end 越界钳制并标记）", () => {
  const text = Array.from({ length: 5 }, (_, i) => `L${i + 1}`).join("\n");
  const ok = sliceTextLines(text, 2, 3);
  assert.deepEqual(
    { start: ok.startLine, end: ok.endLine, out: ok.outOfRange, content: ok.content },
    { start: 2, end: 3, out: undefined, content: "L2\nL3" },
  );
  const startBeyond = sliceTextLines(text, 9);
  assert.equal(startBeyond.outOfRange, true);
  assert.equal(startBeyond.endLine, 5, "endLine 不得倒挂到 totalLines 之外");
  assert.match(startBeyond.hint ?? "", /startLine 9 越界，文件共 5 行/);
  assert.equal(startBeyond.content, "");
  const endBeyond = sliceTextLines(text, 1, 99);
  assert.equal(endBeyond.outOfRange, true);
  assert.equal(endBeyond.endLine, 5, "endLine 越界钳到末行");
  assert.match(endBeyond.hint ?? "", /endLine 99 越界，已钳到文件末行 5/);
  assert.equal(endBeyond.content, "L1\nL2\nL3\nL4\nL5");
  const inverted = sliceTextLines(text, 4, 2);
  assert.equal(inverted.outOfRange, true);
  assert.match(inverted.hint ?? "", /endLine 2 不能小于 startLine 4/);
  assert.equal(sliceTextLines(text, -5, 2).startLine, 1, "负向 startLine 钳到 1 属合法边界");
});

test("Wave 16 交接：assistant-ports 抽取后 @workspace / 拓扑计数 / 幽灵 404 / 提案护栏语义不变", async () => {
  const controller = {
    runList: () => [],
    view: () => undefined,
    tools: () => [],
    archiveListEntries: () => [],
    blackboardRead: () => ({}),
    modelListModels: () => [],
    listGraphs: () => [{ graphId: "g1", name: "G", version: 1, updatedAt: "2026-12-07T00:00:00.000Z" }],
    graphLoad: () => ({ nodes: { n1: {}, n2: {} }, edges: { e1: {} }, version: 1 }),
    start: () => ({}),
    cancel: () => ({}),
    graphApply: () => ({}),
  };
  const mounts = {
    list: () => ({ workspaceDir: "/ws", mounts: [{ alias: "m1", label: "M" }] }),
  };
  const ports = createAssistantInspectPorts({
    workspaceDir: "/ws",
    controller: controller as never,
    mounts: mounts as never,
    prefabs: {} as never,
    modelServiceEnabled: true,
    readers: { readWorkspaceFile: () => ({}), searchWorkspaceFiles: () => ({}) },
  });

  const mountsOut = ports.listMounts!() as { mounts: Array<{ alias: string }> };
  assert.equal(mountsOut.mounts[0]?.alias, "workspace", "list_mounts 必须前置 @workspace");
  const graphs = ports.listWorkspaceGraphs!() as Array<{ nodeCount: number; edgeCount: number }>;
  assert.deepEqual(
    { nodeCount: graphs[0]?.nodeCount, edgeCount: graphs[0]?.edgeCount },
    { nodeCount: 2, edgeCount: 1 },
    "list_workspace_graphs 必须回填拓扑计数",
  );
  await assert.rejects(
    () => Promise.resolve(ports.inspectAcceptance!({ graphId: "g1", nodeUid: "ghost" })),
    /资源不存在：node 'ghost'/,
    "幽灵 nodeUid 必须 404，不得静默成功",
  );
  assert.throws(
    () => ports.applyProposal!({ graphId: "g1", proposal: {}, confirm: true }),
    /提案缺少 ops/,
    "缺 ops 的提案必须拒绝落盘",
  );
});
