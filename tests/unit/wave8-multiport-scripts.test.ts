/** Wave 8 · W8-1 后端单元测试：强类型多输入/多输出端口路由 + 内置 JS 零依赖脚本引擎 + 6 个新预制件。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GraphTopologyDef, NodeExecutorV2, NodeRequestV2, NodeResultV2 } from "@calcite/contract";
import { BUILTIN_PREFABS, PrefabRegistry } from "@calcite/prefab";
import { SlotArchiveStore } from "@calcite/archive";
import { MessageFlowRuntimeV2 } from "@calcite/runtime";
import { ScriptNodeExecutor } from "@calcite/node-agent";

function tmpDir(prefix = "calcite-w8-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("W8-1 预制件：包含视频/音频/文档资源方格与 3 个内置功能脚本预制件（共 20 件）", () => {
  const ids = new Set(BUILTIN_PREFABS.map((p) => p.id));
  assert.ok(BUILTIN_PREFABS.length >= 20);
  for (const id of [
    "builtin:source-video",
    "builtin:source-audio",
    "builtin:source-document",
    "builtin:script-js",
    "builtin:script-split-json",
    "builtin:script-merge-text",
  ]) {
    assert.ok(ids.has(id), `缺少内置预制件 ${id}`);
  }
});

test("W8-1 ScriptNodeExecutor：内置 JS 引擎零依赖执行、接收 portInputs 并返回多端口 portOutputs", async () => {
  const ws = tmpDir();
  try {
    const registry = new PrefabRegistry({ workspaceDir: ws });
    const topology: GraphTopologyDef = {
      schemaVersion: 2,
      id: "g_w8_multiport",
      name: "多端口脚本流水线",
      profileTags: [],
      version: 1,
      maxLoopCount: 3,
      blackboard: {},
      nodes: {
        src_a: {
          uid: "src_a",
          prefabId: "builtin:source-text",
          primitive: "source",
          overrides: { label: "源 A", source: { active: true, mode: "text", defaultContent: "ALPHA" } },
          lifecycle: "active",
          execMode: "active",
        },
        src_b: {
          uid: "src_b",
          prefabId: "builtin:source-text",
          primitive: "source",
          overrides: { label: "源 B", source: { active: true, mode: "text", defaultContent: "BETA" } },
          lifecycle: "active",
          execMode: "active",
        },
        js_router: {
          uid: "js_router",
          prefabId: "builtin:script-js",
          primitive: "script",
          overrides: {
            label: "多进多出脚本",
            ports: {
              inputs: [
                { id: "left", label: "左入", dataType: "text" },
                { id: "right", label: "右入", dataType: "text" },
              ],
              outputs: [
                { id: "upper", label: "大写", dataType: "text" },
                { id: "lower", label: "小写", dataType: "text" },
              ],
            },
            script: {
              runtime: "js",
              command: "",
              timeoutMs: 5000,
              code: `
                const l = (inputs.ports.left || []).join('');
                const r = (inputs.ports.right || []).join('');
                const combined = l + '+' + r;
                return {
                  content: combined,
                  portOutputs: {
                    upper: { content: combined.toUpperCase() },
                    lower: { content: combined.toLowerCase() },
                  },
                };
              `,
            },
          },
          lifecycle: "active",
          execMode: "active",
        },
        sink_upper: {
          uid: "sink_upper",
          prefabId: "builtin:sink-preview",
          primitive: "sink",
          overrides: { label: "大写接收" },
          lifecycle: "active",
          execMode: "active",
        },
        sink_lower: {
          uid: "sink_lower",
          prefabId: "builtin:sink-preview",
          primitive: "sink",
          overrides: { label: "小写接收" },
          lifecycle: "active",
          execMode: "active",
        },
      },
      edges: {
        e1: { id: "e1", from: "src_a", to: "js_router", toPort: "left", kind: "required", enabled: true },
        e2: { id: "e2", from: "src_b", to: "js_router", toPort: "right", kind: "required", enabled: true },
        e3: { id: "e3", from: "js_router", to: "sink_upper", fromPort: "upper", kind: "required", enabled: true },
        e4: { id: "e4", from: "js_router", to: "sink_lower", fromPort: "lower", kind: "required", enabled: true },
      },
    };

    const archive = new SlotArchiveStore({ workspaceDir: ws });
    const runtime = new MessageFlowRuntimeV2({
      topology,
      prefabs: registry,
      archive,
      executors: {
        create: async (node): Promise<NodeExecutorV2> => {
          if (node.primitive === "script") {
            return new ScriptNodeExecutor(node, { runId: "r_w8" });
          }
          return {
            nodeUid: node.uid,
            execute: async (req: NodeRequestV2): Promise<NodeResultV2> => ({ content: req.input }),
            reset: async () => undefined,
            refresh: () => undefined,
            dispose: () => undefined,
          };
        },
      },
    });

    const report = await runtime.run({
      graphId: topology.id,
      branchId: "main",
      target: { mode: "full" },
    });
    assert.equal(report.status, "completed");
    assert.equal(report.outputs.sink_upper, "ALPHA+BETA");
    assert.equal(report.outputs.sink_lower, "alpha+beta");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("W8-1 ScriptNodeExecutor：JS 语法错误 / 超时安全返回 error 不崩溃", async () => {
  const ws = tmpDir();
  try {
    const exec = new ScriptNodeExecutor(
      {
        uid: "s_err",
        primitive: "script",
        execMode: "active",
        configHash: "test-hash",
        config: {
          label: "坏脚本",
          persona: "",
          toolMode: "none",
          tools: [],
          references: [],
          outputContract: { mode: "text" },
          joinPolicy: "AND",
          retry: { maxAttempts: 1, backoffMs: 0, retryOn: [] },
          blackboardReads: [],
          blackboardWrites: [],
          workspaceIsolation: "shared",
          snapshotBeforeRun: false,
          script: { runtime: "js", command: "", code: "const x = (", timeoutMs: 2000 },
        },
        incoming: [],
        outgoing: [],
        barrierIncoming: [],
        rejectIncoming: [],
        rejectOutgoing: [],
        errorOutgoing: [],
        conditionalOutgoing: {},
      },
      { runId: "r_err" },
    );
    const res = await exec.execute({
      node: {} as any,
      input: "hi",
      entry: 1,
      blackboardSlice: {},
      cwd: ws,
    });
    assert.match(res.error ?? "", /script_syntax_error/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
