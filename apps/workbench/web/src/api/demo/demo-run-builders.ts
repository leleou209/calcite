/**
 * DemoDaemon domain handlers — demo-run-builders.
 */
import type {
  NodeInstance,
  RunView,
  SlotEntry,
  Topology,
} from "../../types.ts";

import type { TransportEvent } from "../transport.ts";

import { clone, now } from "./demo-constants.ts";

import type { DemoDaemonState } from "./demo-state.ts";

import { requireGraph } from "./demo-workspace-handlers.ts";

export function toolTracesFor(d: DemoDaemonState, run: RunView): Array<{
    id: string;
    runId: string;
    nodeUid: string;
    entry: number;
    tool: string;
    phase: string;
    status: string;
    exitCode?: number;
    seq: number;
    startedAt?: number;
    endedAt?: number;
    durationMs?: number;
    summary: string;
    truncated: boolean;
    redacted: boolean;
  }> {
    const base = (id: string, nodeUid: string, tool: string, summary: string, seq: number) => ({
      id,
      runId: run.runId,
      nodeUid,
      entry: 3,
      tool,
      phase: "finish",
      status: "ok",
      seq,
      startedAt: now - (10 - seq) * 1000,
      endedAt: now - (10 - seq) * 1000 + 900,
      durationMs: 900 + seq * 120,
      summary,
      truncated: false,
      redacted: true,
    });
    return [
      { ...base("trace-n_engineer-3-1", "n_engineer", "bash", "npm test → 15/15 通过", 1), exitCode: 0 },
      base("trace-n_engineer-3-2", "n_engineer", "read", "读取 src/portcheck.ts（4.2 KB）", 2),
      base("trace-n_inspector-2-1", "n_inspector", "judge_decision", "PASS：逐条验收 3/3", 3),
    ];
  }

export function makeRunView(d: DemoDaemonState, runId: string, graphId: string, status: RunView["status"]): RunView {
    const graph = requireGraph(d, graphId);
    const statuses: RunView["nodes"] = Object.keys(graph.nodes).map((uid, i) => ({
      nodeUid: uid,
      status: status === "waiting" && i === 2 ? "waiting" : i < 2 ? "complete" : i === 2 ? "running" : "idle",
      latestEntry: i < 3 ? 1 : undefined,
      assurance: i === 1 ? "attested" : "recorded",
      costUsd: [0.02, 0.12, 0.34][i] ?? 0,
    }));
    return {
      derived: true,
      runId,
      asOfSeq: 8,
      graphId,
      branchId: "main",
      goal: { text: "为 portcheck 补齐非法端口用例并跑通全部测试", source: "user_supplied" },
      status,
      ...(status === "completed" ? { finalReason: "ok" as const } : {}),
      inputs: [{ nodeUid: "n_source", entry: 1, content: "为 portcheck 补齐非法端口用例" }],
      nodes: statuses,
      decisions: [{ nodeUid: "n_inspector", entry: 1, verdict: "REJECT", reason: "缺少非法端口用例" }],
      acceptance: {
        declared: ["测试全部通过", "无未处理 TODO", "文件 Diff 已复核"],
        checked: [
          { criterion: "测试全部通过", met: true, evidenceRef: "trace-n_engineer-3-1" },
          { criterion: "无未处理 TODO", met: true },
          { criterion: "文件 Diff 已复核", met: "unverifiable" },
        ],
        unverifiable: ["文件 Diff 已复核"],
        sinkArtifacts: status === "completed" ? ["src/portcheck.ts"] : [],
        missingSink: [],
      },
      assurance: "correlated",
      costSummary: { totalUsd: 0.48, totalTokens: 31200, byNode: {} },
      artifacts: [{ path: "src/portcheck.ts", version: 3, producerNodeUid: "n_engineer" }],
    };
  }

export function makeEvents(d: DemoDaemonState, run: RunView, status: string): TransportEvent[] {
    const at = (seq: number): number => now - (20 - seq) * 1000;
    return [
      { seq: 1, type: "run_started", timestamp: at(1), data: { runId: run.runId, graphId: run.graphId, branchId: run.branchId, mode: "full" } },
      { seq: 2, type: "node_completed", nodeId: "n_source", timestamp: at(2), data: { entry: 1, costUsd: 0.01 } },
      { seq: 3, type: "node_started", nodeId: "n_planner", timestamp: at(3), data: { entry: 1 } },
      { seq: 4, type: "node_completed", nodeId: "n_planner", timestamp: at(4), data: { entry: 1, costUsd: 0.09 } },
      { seq: 5, type: "node_started", nodeId: "n_engineer", timestamp: at(5), data: { entry: 1 } },
      { seq: 6, type: "node_completed", nodeId: "n_engineer", timestamp: at(6), data: { entry: 1, costUsd: 0.18 } },
      { seq: 7, type: "node_started", nodeId: "n_inspector", timestamp: at(7), data: { entry: 1 } },
      { seq: 8, type: "node_rejected", nodeId: "n_inspector", timestamp: at(8), data: { entry: 1, reason: "缺少非法端口用例", costUsd: 0.04 } },
      { seq: 9, type: "reject_reset", nodeId: "n_inspector", timestamp: at(9), data: { targets: ["n_engineer"], chain: ["n_engineer"] } },
      { seq: 10, type: "node_started", nodeId: "n_engineer", timestamp: at(10), data: { entry: 2 } },
      { seq: 11, type: "blackboard_written", nodeId: "n_engineer", timestamp: at(11), data: { key: "issues", value: [{ id: "ISS-3", status: "fixed" }], version: 2 } },
      { seq: 12, type: "artifact_written", nodeId: "n_engineer", timestamp: at(12), data: { path: "src/portcheck.ts", version: 3 } },
      { seq: 13, type: "node_completed", nodeId: "n_engineer", timestamp: at(13), data: { entry: 2, costUsd: 0.21 } },
      { seq: 14, type: "node_started", nodeId: "n_inspector", timestamp: at(14), data: { entry: 2 } },
      { seq: 15, type: "node_completed", nodeId: "n_inspector", timestamp: at(15), data: { entry: 2, costUsd: 0.06 } },
      { seq: 16, type: "gate_waiting", nodeId: "n_engineer", timestamp: at(16), data: { gateId: "gate-1", prompt: "请求放宽单测时间预算", status } },
      { seq: 17, type: "run_ended", timestamp: at(17), data: { status } },
    ];
  }

export function makeChamberTestRun(d: DemoDaemonState, 
    runId: string,
    parentGraphId: string,
    chamberPath: string[],
    chamberInputs: Record<string, unknown> | undefined,
    goalText?: string,
  ): RunView {
    const parentGraph = requireGraph(d, parentGraphId);
    let cursor: Topology | undefined = parentGraph;
    let chamberLabel = chamberPath[chamberPath.length - 1] ?? "子舱室";
    for (const seg of chamberPath) {
      const targetNode: NodeInstance | undefined = cursor?.nodes[seg];
      if (!targetNode) {
        cursor = undefined;
        break;
      }
      chamberLabel = String(targetNode.overrides?.label ?? seg);
      cursor = targetNode.overrides?.subgraph?.inlineGraph;
    }
    const innerGraph = cursor;
    const chamberGraphId = `${parentGraphId}__chamber__${chamberPath.join("__")}`;
    const innerNodes = innerGraph ? Object.values(innerGraph.nodes) : [];
    const inputSummary = chamberInputs && Object.keys(chamberInputs).length > 0
      ? Object.entries(chamberInputs)
        .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
        .join("\n")
      : (goalText?.trim() || `独立试跑舱室「${chamberLabel}」`);
    const ts = Date.now();
    const entriesByNode: Record<string, SlotEntry[]> = {};
    const runNodes: RunView["nodes"] = innerNodes.map((nodeInst, idx) => {
      const label = String(nodeInst.overrides?.label ?? nodeInst.uid);
      const entryTs = ts - (innerNodes.length - idx) * 400;
      const entryRecord: SlotEntry = {
        entry: 1,
        status: "complete",
        timestamp: entryTs,
        inputsByEdge: idx === 0
          ? {
            chamber_in: {
              fromNodeUid: "__chamber_input__",
              fromEntry: 1,
              edgeKind: "required",
              content: inputSummary,
            },
          }
          : {},
        output: {
          content: `[Demo 舱室试跑] ${label} 已完成处理。\n输入摘要：${inputSummary.slice(0, 160)}`,
          ...(nodeInst.primitive === "judge" ? { verdict: "PASS", reason: "Demo 舱室校验通过" } : {}),
        },
        cost: {
          inputTokens: 420 + idx * 90,
          outputTokens: 180 + idx * 45,
          cacheReadTokens: 0,
          estimatedUsd: 0.004,
          durationMs: 320 + idx * 110,
          model: String(nodeInst.overrides?.model ?? "demo-model"),
        },
        assurance: "recorded",
        toolTraceIds: [],
      };
      entriesByNode[nodeInst.uid] = [entryRecord];
      return {
        nodeUid: nodeInst.uid,
        status: "complete",
        latestEntry: 1,
        assurance: "recorded",
        costUsd: 0.004,
        ...(nodeInst.primitive === "judge" ? { lastVerdict: "PASS" as const } : {}),
      };
    });
    d.slotEntries.set(chamberGraphId, entriesByNode);
    if (innerGraph?.id && innerGraph.id !== chamberGraphId && !d.graphs.has(innerGraph.id)) {
      d.slotEntries.set(innerGraph.id, clone(entriesByNode));
    }
    const totalUsd = Number((innerNodes.length * 0.004).toFixed(4));
    return {
      derived: true,
      runId,
      asOfSeq: innerNodes.length * 2 + 2,
      graphId: parentGraphId,
      branchId: d.activeBranches.get(parentGraphId) ?? "main",
      goal: {
        text: goalText?.trim() || `舱室试跑 · ${chamberLabel}`,
        source: "user_supplied",
      },
      status: "completed",
      finalReason: "ok",
      inputs: [{ nodeUid: "__chamber_input__", entry: 1, content: inputSummary }],
      nodes: runNodes,
      decisions: [],
      acceptance: {
        declared: [],
        checked: [],
        unverifiable: [],
        sinkArtifacts: [],
        missingSink: [],
      },
      assurance: "recorded",
      costSummary: { totalUsd, totalTokens: innerNodes.length * 600, byNode: {} },
      artifacts: [],
      chamberPath: [...chamberPath],
      chamberGraphId,
      chamberTest: true,
    };
  }

export function makeChamberTestEvents(d: DemoDaemonState, run: RunView): TransportEvent[] {
    const baseAt = Date.now() - (run.nodes.length * 2 + 2) * 200;
    const events: TransportEvent[] = [
      {
        seq: 1,
        type: "run_started",
        timestamp: baseAt,
        data: {
          runId: run.runId,
          graphId: run.graphId,
          chamberGraphId: run.chamberGraphId,
          chamberPath: run.chamberPath,
          chamberTest: true,
        },
      },
    ];
    let seq = 2;
    for (const nodeItem of run.nodes) {
      events.push({
        seq,
        type: "node_started",
        nodeId: nodeItem.nodeUid,
        timestamp: baseAt + seq * 200,
        data: { entry: 1 },
      });
      seq += 1;
      events.push({
        seq,
        type: "node_completed",
        nodeId: nodeItem.nodeUid,
        timestamp: baseAt + seq * 200,
        data: { entry: 1, costUsd: nodeItem.costUsd ?? 0 },
      });
      seq += 1;
    }
    events.push({
      seq,
      type: "run_ended",
      timestamp: baseAt + seq * 200,
      data: { status: run.status, finalReason: run.finalReason ?? "ok", chamberTest: true },
    });
    return events;
  }

