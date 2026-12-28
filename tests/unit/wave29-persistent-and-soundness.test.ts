/**
 * Wave 29 Phase 29A —— 持久图内核（Persistent Graph）、`return` 回环、`FlowLoopExecutor`
 * 与三类确定性应用节点全量流水线健全度诊断回归测试。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type {
  CompiledNodePlan,
  ExecutorFactoryV2,
  GraphTopologyDef,
  NodeExecutorV2,
  NodeRequestV2,
  NodeResultV2,
} from "@calcite/contract";
import { SlotArchiveStore } from "@calcite/archive";
import {
  compileGraphV2,
  computeReturnResetSubgraph,
  diagnoseGraphV2,
} from "@calcite/graph";
import { DefaultExecutorFactoryV2, FlowLoopExecutor } from "@calcite/node-agent";
import { BUILTIN_PREFABS, PrefabRegistry, getSharedNodeSpec } from "@calcite/prefab";
import { MessageFlowRuntimeV2 } from "@calcite/runtime";

function withTempWorkspace(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "calcite-w29-"));
  return Promise.resolve(fn(dir)).finally(() => {
    rmSync(dir, { recursive: true, force: true });
  });
}

function baseGraph(overrides: Partial<GraphTopologyDef> = {}): GraphTopologyDef {
  return {
    schemaVersion: 2,
    id: "g_w29",
    name: "W29 Test Graph",
    profileTags: [],
    version: 1,
    maxLoopCount: 5,
    blackboard: {},
    nodes: {},
    edges: {},
    ...overrides,
  };
}

describe("Wave 29 · Prefab & SharedNodeSpec completeness", () => {
  it("registers all 3 new NodeClassIds and 4 frozen builtin prefabs with dual-channel metadata", () => {
    for (const cls of ["work_terminal", "work_browser", "flow_loop"] as const) {
      const spec = getSharedNodeSpec(cls);
      assert.equal(spec.kindId, cls);
      assert.equal(spec.primitive, "script");
      assert.equal(spec.capabilities.usesModel, false);
    }
    const ids = [
      "builtin:work-terminal",
      "builtin:work-browser",
      "builtin:loop-driver",
      "builtin:loop-goback",
    ];
    for (const id of ids) {
      const def = BUILTIN_PREFABS.find((p) => p.id === id);
      assert.ok(def, `missing builtin prefab ${id}`);
      assert.ok(def.canonical?.nameEn, `${id} missing canonical.nameEn`);
      assert.ok(def.annotation?.summary, `${id} missing human annotation`);
      assert.ok(def.aiPrompt && def.aiPrompt.length > 10, `${id} missing aiPrompt`);
    }
  });
});

describe("Wave 29 · Soundness & Static Diagnostics (E14–E16 / E19–E22 / W10–W11)", () => {
  it("blocks invalid return source (E14), non-ancestor target (E15), and agent/cooldown guard (E16) without mode toggles", async () => {
    await withTempWorkspace((dir) => {
      const prefabs = new PrefabRegistry({ workspaceDir: dir });

      // E14 + E15 + E16 (agent inside loop & continuous cooldown < 100)
      const g1 = baseGraph({
        nodes: {
          src: { uid: "src", primitive: "source", lifecycle: "active", execMode: "active", overrides: { label: "src", source: { active: true, mode: "text", defaultContent: "hi" } } },
          agent1: { uid: "agent1", primitive: "worker", prefabId: "builtin:engineer", lifecycle: "active", execMode: "active", overrides: { label: "eng" } },
          back: { uid: "back", primitive: "script", prefabId: "builtin:loop-goback", lifecycle: "active", execMode: "active", overrides: { label: "back" } },
          side: { uid: "side", primitive: "script", prefabId: "builtin:script-js", lifecycle: "active", execMode: "active", overrides: { label: "side" } },
        },
        edges: {
          e1: { id: "e1", from: "src", to: "agent1", kind: "required", enabled: true },
          e2: { id: "e2", from: "agent1", to: "back", kind: "required", enabled: true },
          r_agent: {
            id: "r_agent",
            from: "back",
            to: "agent1",
            kind: "return",
            enabled: true,
            returnPolicy: { resetMode: "warm", continuous: true, cooldownMs: 50 },
          },
          r_side: {
            id: "r_side",
            from: "back",
            to: "side",
            kind: "return",
            enabled: true,
            returnPolicy: { resetMode: "warm", maxIterations: 3 },
          },
          r_bad_src: {
            id: "r_bad_src",
            from: "agent1",
            to: "side",
            kind: "return",
            enabled: true,
          },
        },
      });

      const diags = diagnoseGraphV2(g1, prefabs);
      const codes = new Set(diags.filter((d) => d.severity === "error").map((d) => d.code));
      assert.ok(codes.has("E14_return_invalid_source"), "expected E14");
      assert.ok(codes.has("E15_return_invalid_target"), "expected E15 for non-ancestor target");
      assert.ok(codes.has("E16_return_guard_and_agent"), "expected E16 for agent in loop & cooldown < 100");
    });
  });

  it("validates work_terminal (E19), work_browser (E20/E13), flow_loop (E21/E22/W06), and exempts live endpoints from W02", async () => {
    await withTempWorkspace((dir) => {
      const prefabs = new PrefabRegistry({ workspaceDir: dir });

      // Invalid work_terminal + work_browser + flow_loop configs
      const badGraph = baseGraph({
        nodes: {
          term: {
            uid: "term",
            primitive: "script",
            prefabId: "builtin:work-terminal",
            lifecycle: "active",
            execMode: "active",
            overrides: {
              workTerminal: {
                steps: [
                  { id: "s1", command: "npm run dev", longRunning: true },
                  { id: "s2", command: "echo unreachable", longRunning: false },
                ],
                errorPattern: "[invalid-regex",
                stallTimeoutMs: 500,
              },
            },
          },
          browser: {
            uid: "browser",
            primitive: "script",
            prefabId: "builtin:work-browser",
            lifecycle: "active",
            execMode: "active",
            overrides: {
              workBrowser: {
                displayMode: "standalone_window",
                sourceMode: "url",
                url: "file:///etc/passwd",
                enableAppBridge: true,
                bridgeBlackboardKeys: ["undeclared_key"],
              },
            },
          },
          drv: {
            uid: "drv",
            primitive: "script",
            prefabId: "builtin:loop-driver",
            lifecycle: "active",
            execMode: "bypass",
            overrides: {
              flowLoop: { role: "driver", mode: "count", count: 50, maxIterations: 10 },
            },
          },
          body: {
            uid: "body",
            primitive: "script",
            prefabId: "builtin:script-js",
            lifecycle: "active",
            execMode: "active",
            overrides: {},
          },
        },
        edges: {
          eb: { id: "eb", from: "drv", to: "body", kind: "conditional", conditionRoute: "body", enabled: true },
        },
      });

      const diags = diagnoseGraphV2(badGraph, prefabs);
      const errCodes = new Set(diags.filter((d) => d.severity === "error").map((d) => d.code));
      const warnCodes = new Set(diags.filter((d) => d.severity === "warning").map((d) => d.code));

      assert.ok(errCodes.has("E19_work_terminal_invalid_config"), "expected E19");
      assert.ok(errCodes.has("E20_work_browser_invalid_config"), "expected E20 for file:// URL");
      assert.ok(errCodes.has("E13_unknown_blackboard_key"), "expected E13 for Bridge blackboard key");
      assert.ok(errCodes.has("E21_flow_loop_invalid_config_or_topology"), "expected E21");
      assert.ok(warnCodes.has("W06_bypass_type_mismatch"), "expected W06 for bypassed flow_loop");

      // Unified graph with live work_terminal -> work_browser has ZERO errors and NO W02_dead_end (no mode toggle needed!)
      const goodUnified = baseGraph({
        nodes: {
          term: {
            uid: "term",
            primitive: "script",
            prefabId: "builtin:work-terminal",
            lifecycle: "active",
            execMode: "active",
            overrides: {
              workTerminal: {
                steps: [
                  { id: "s1", command: "pnpm build", longRunning: false },
                  { id: "s2", command: "pnpm dev", longRunning: true },
                ],
                readiness: { kind: "tcp_port", port: 3000 },
              },
            },
          },
          browser: {
            uid: "browser",
            primitive: "script",
            prefabId: "builtin:work-browser",
            lifecycle: "active",
            execMode: "active",
            overrides: {
              workBrowser: {
                displayMode: "dock_tab",
                sourceMode: "port_watch",
                lifecycleMode: "live_host",
                watchPort: 3000,
              },
            },
          },
        },
        edges: {
          e1: { id: "e1", from: "term", fromPort: "sustained", to: "browser", toPort: "url", kind: "required", enabled: true },
        },
      });
      const goodDiags = diagnoseGraphV2(goodUnified, prefabs);
      assert.equal(goodDiags.filter((d) => d.severity === "error").length, 0);
      assert.equal(
        goodDiags.some((d) => d.code === "W02_dead_end"),
        false,
        "live_host work_browser should not trigger W02_dead_end",
      );

      // E22: overlapping non-nested return ranges
      const overlapGraph = baseGraph({
        nodes: {
          a: { uid: "a", primitive: "script", prefabId: "builtin:script-js", lifecycle: "active", execMode: "active", overrides: {} },
          b: { uid: "b", primitive: "script", prefabId: "builtin:script-js", lifecycle: "active", execMode: "active", overrides: {} },
          c: { uid: "c", primitive: "script", prefabId: "builtin:loop-goback", lifecycle: "active", execMode: "active", overrides: {} },
          d: { uid: "d", primitive: "script", prefabId: "builtin:loop-goback", lifecycle: "active", execMode: "active", overrides: {} },
        },
        edges: {
          e1: { id: "e1", from: "a", to: "b", kind: "required", enabled: true },
          e2: { id: "e2", from: "b", to: "c", kind: "required", enabled: true },
          e3: { id: "e3", from: "c", to: "d", kind: "required", enabled: true },
          r1: { id: "r1", from: "c", to: "a", kind: "return", enabled: true, returnPolicy: { resetMode: "warm", maxIterations: 3 } },
          r2: { id: "r2", from: "d", to: "b", kind: "return", enabled: true, returnPolicy: { resetMode: "warm", maxIterations: 3 } },
        },
      });
      const overlapDiags = diagnoseGraphV2(overlapGraph, prefabs);
      assert.ok(
        overlapDiags.some((d) => d.code === "E22_return_cross_chamber_or_overlap"),
        "expected E22 for overlapping return ranges",
      );
    });
  });

  it("excludes return edges from reverseAdj and computes returnResetSubgraph accurately", async () => {
    await withTempWorkspace((dir) => {
      const prefabs = new PrefabRegistry({ workspaceDir: dir });
      const g = baseGraph({
        nodes: {
          drv: { uid: "drv", primitive: "script", prefabId: "builtin:loop-driver", lifecycle: "active", execMode: "active", overrides: {} },
          work: { uid: "work", primitive: "script", prefabId: "builtin:script-js", lifecycle: "active", execMode: "active", overrides: {} },
          back: { uid: "back", primitive: "script", prefabId: "builtin:loop-goback", lifecycle: "active", execMode: "active", overrides: {} },
          out: { uid: "out", primitive: "sink", prefabId: "builtin:sink-preview", lifecycle: "active", execMode: "active", overrides: {} },
        },
        edges: {
          e_body: { id: "e_body", from: "drv", to: "work", kind: "conditional", conditionRoute: "body", enabled: true },
          e_w2b: { id: "e_w2b", from: "work", to: "back", kind: "required", enabled: true },
          e_ret: { id: "e_ret", from: "back", to: "drv", toPort: "loop_back", kind: "return", enabled: true, returnPolicy: { resetMode: "warm", maxIterations: 5 } },
          e_done: { id: "e_done", from: "drv", to: "out", kind: "conditional", conditionRoute: "done", enabled: true },
        },
      });
      const plan = compileGraphV2(g, prefabs);
      assert.deepEqual(computeReturnResetSubgraph(g), { e_ret: ["work"] });
      assert.deepEqual(plan.returnResetSubgraph, { e_ret: ["work"] });
      assert.equal(
        plan.reverseAdj["drv"]?.includes("back"),
        false,
        "return edge must not appear in reverseAdj",
      );
    });
  });
});

describe("Wave 29 · RuntimeV2 Deterministic Loops (for_each + return + External AND-Barrier)", () => {
  it("runs a 0-Agent for_each loop with external AND-Barrier input preserved across all iterations", async () => {
    await withTempWorkspace(async (dir) => {
      const prefabs = new PrefabRegistry({ workspaceDir: dir });
      const archive = new SlotArchiveStore({ workspaceDir: dir });

      const graph = baseGraph({
        nodes: {
          list_src: {
            uid: "list_src",
            primitive: "source",
            lifecycle: "active",
            execMode: "active",
            overrides: { source: { active: true, mode: "text", defaultContent: JSON.stringify(["a", "b", "c"]) } },
          },
          prefix_src: {
            uid: "prefix_src",
            primitive: "source",
            lifecycle: "active",
            execMode: "active",
            overrides: { source: { active: true, mode: "text", defaultContent: "ITEM:" } },
          },
          drv: {
            uid: "drv",
            primitive: "script",
            prefabId: "builtin:loop-driver",
            lifecycle: "active",
            execMode: "active",
            overrides: {
              flowLoop: {
                role: "driver",
                mode: "for_each",
                maxIterations: 10,
                collectMode: "array_json",
              },
            },
          },
          transform: {
            uid: "transform",
            primitive: "script",
            prefabId: "builtin:script-js",
            lifecycle: "active",
            execMode: "active",
            overrides: {
              joinPolicy: "AND",
              ports: {
                inputs: [
                  { id: "item", label: "item", dataType: "text", role: "required" },
                  { id: "prefix", label: "prefix", dataType: "text", role: "required" },
                ],
                outputs: [{ id: "out", label: "out", dataType: "text", role: "normal" }],
              },
            },
          },
          back: {
            uid: "back",
            primitive: "script",
            prefabId: "builtin:loop-goback",
            lifecycle: "active",
            execMode: "active",
            overrides: {
              flowLoop: { role: "go_back", condition: { kind: "always" }, maxIterations: 10 },
            },
          },
          sink: {
            uid: "sink",
            primitive: "sink",
            prefabId: "builtin:sink-preview",
            lifecycle: "active",
            execMode: "active",
            overrides: { sink: { outputPath: "loop-out.json", format: "json", writeFile: false } },
          },
        },
        edges: {
          e_in: { id: "e_in", from: "list_src", to: "drv", toPort: "in", kind: "required", enabled: true },
          e_body: { id: "e_body", from: "drv", fromPort: "body", to: "transform", toPort: "item", kind: "conditional", conditionRoute: "body", enabled: true },
          e_ext: { id: "e_ext", from: "prefix_src", to: "transform", toPort: "prefix", kind: "required", enabled: true },
          e_t2b: { id: "e_t2b", from: "transform", to: "back", kind: "required", enabled: true },
          e_ret: {
            id: "e_ret",
            from: "back",
            fromPort: "return",
            to: "drv",
            toPort: "loop_back",
            kind: "return",
            enabled: true,
            returnPolicy: { resetMode: "warm", maxIterations: 10 },
          },
          e_done: { id: "e_done", from: "drv", fromPort: "done", to: "sink", kind: "conditional", conditionRoute: "done", enabled: true },
        },
      });

      const factory: ExecutorFactoryV2 = {
        async create(node: CompiledNodePlan): Promise<NodeExecutorV2> {
          if (node.config.flowLoop) return new FlowLoopExecutor(node);
          if (node.uid === "transform") {
            return {
              nodeUid: node.uid,
              async execute(req: NodeRequestV2): Promise<NodeResultV2> {
                const item = req.portInputs?.item?.[0]?.content ?? "";
                const prefix = req.portInputs?.prefix?.[0]?.content ?? "";
                return { content: `${prefix}${item.toUpperCase()}` };
              },
              async reset() {},
              refresh() {},
              dispose() {},
            };
          }
          return new DefaultExecutorFactoryV2().create(node, {
            workspaceDir: dir,
            graphId: graph.id,
            runId: "r1",
            branchId: "main",
          });
        },
      };

      const rt = new MessageFlowRuntimeV2({
        topology: graph,
        prefabs,
        archive,
        executors: factory,
      });

      const report = await rt.run({
        graphId: graph.id,
        branchId: "main",
        target: { mode: "full" },
      });

      assert.equal(report.status, "completed");
      assert.equal(report.finalReason, "ok");
      assert.deepEqual(JSON.parse(report.outputs["sink"] ?? "[]"), [
        "ITEM:A",
        "ITEM:B",
        "ITEM:C",
      ]);
    });
  });
});

describe("Wave 29 · Persistent Graph (sustained + async signals + warm/cold return + clean stop)", () => {
  it("stays alive in sustained mode, reacts to async signals, supports cold return restart, and stops cleanly", async () => {
    await withTempWorkspace(async (dir) => {
      const prefabs = new PrefabRegistry({ workspaceDir: dir });
      const archive = new SlotArchiveStore({ workspaceDir: dir });

      const graph = baseGraph({
        nodes: {
          term: {
            uid: "term",
            primitive: "script",
            prefabId: "builtin:work-terminal",
            lifecycle: "active",
            execMode: "active",
            overrides: {
              workTerminal: {
                steps: [{ id: "s1", command: "dev server", longRunning: true }],
                readiness: { kind: "tcp_port", port: 4173 },
              },
            },
          },
          browser: {
            uid: "browser",
            primitive: "script",
            prefabId: "builtin:work-browser",
            lifecycle: "active",
            execMode: "active",
            overrides: {
              workBrowser: {
                displayMode: "dock_tab",
                sourceMode: "port_watch",
                lifecycleMode: "live_host",
                watchPort: 4173,
              },
            },
          },
          recover: {
            uid: "recover",
            primitive: "script",
            prefabId: "builtin:loop-goback",
            lifecycle: "active",
            execMode: "active",
            overrides: {
              flowLoop: { role: "go_back", condition: { kind: "always" }, maxIterations: 2 },
            },
          },
        },
        edges: {
          e_ready: { id: "e_ready", from: "term", fromPort: "sustained", to: "browser", toPort: "url", kind: "required", enabled: true },
          e_stall: { id: "e_stall", from: "term", fromPort: "stalled", to: "recover", kind: "conditional", conditionRoute: "stalled", enabled: true },
          e_cold_ret: {
            id: "e_cold_ret",
            from: "recover",
            fromPort: "return",
            to: "term",
            kind: "return",
            enabled: true,
            returnPolicy: { resetMode: "cold", maxIterations: 2 },
          },
        },
      });

      let termStarts = 0;
      let termStops = 0;
      let browserStarts = 0;
      const events: string[] = [];

      const factory: ExecutorFactoryV2 = {
        async create(node: CompiledNodePlan): Promise<NodeExecutorV2> {
          if (node.config.flowLoop) return new FlowLoopExecutor(node);
          if (node.uid === "term") {
            return {
              nodeUid: "term",
              async execute(): Promise<NodeResultV2> {
                termStarts += 1;
                return {
                  content: `http://127.0.0.1:4173 (boot #${termStarts})`,
                  sustained: true,
                  portOutputs: {
                    sustained: { content: JSON.stringify({ url: "http://127.0.0.1:4173", boot: termStarts }) },
                  },
                  signalMeta: { port: 4173, boot: termStarts },
                };
              },
              async reset() {},
              refresh() {},
              async stopService() {
                termStops += 1;
              },
              dispose() {},
            };
          }
          if (node.uid === "browser") {
            return {
              nodeUid: "browser",
              async execute(req): Promise<NodeResultV2> {
                browserStarts += 1;
                return {
                  content: `mounted:${req.input}`,
                  sustained: true,
                  portOutputs: { ready: { content: "ok" } },
                };
              },
              async reset() {},
              refresh() {},
              dispose() {},
            };
          }
          throw new Error(`unexpected node ${node.uid}`);
        },
      };

      let termStopsBeforeFinalStop = -1;
      const rt = new MessageFlowRuntimeV2({
        topology: graph,
        prefabs,
        archive,
        executors: factory,
        onEvent: (ev) => {
          events.push(ev.type);
          if (ev.type === "run_sustained_idle" && termStarts === 1) {
            // 首次进入常驻空闲态：模拟工作终端发出停滞信号 -> 触发 recover -> cold return 重启 term！
            rt.emitExternalSignal({
              nodeUid: "term",
              kind: "stalled",
              route: "stalled",
              content: "no output for 30s",
            });
          } else if (ev.type === "run_sustained_idle" && termStarts === 2) {
            // 冷重启成功再次进入 sustained 后，由用户优雅停机
            termStopsBeforeFinalStop = termStops;
            void rt.stopPersistentRun();
          }
        },
      });

      const report = await rt.run({
        graphId: graph.id,
        branchId: "main",
        target: { mode: "full" },
      });

      assert.equal(report.status, "completed");
      assert.equal(report.finalReason, "stopped_by_user");
      assert.equal(termStarts, 2, "cold return should restart term a second time");
      assert.equal(termStopsBeforeFinalStop, 1, "cold return should invoke stopService once before restarting");
      assert.equal(termStops, 2, "graceful stopPersistentRun should await stopService for the active second instance");
      assert.ok(browserStarts >= 1, "browser should mount once term enters sustained");
      assert.ok(events.includes("node_sustained"));
      assert.ok(events.includes("return_loop_triggered"));
      assert.ok(events.includes("run_sustained_idle"));
      assert.ok(events.includes("node_service_stopped"));
    });
  });
});
