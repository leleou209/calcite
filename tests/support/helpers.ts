/**
 * 测试共用助手：确定性假执行器、常用图与受管临时目录。
 * 假执行器不碰 LLM/网络，保证单元与集成测试可重复、可断言。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { GraphDef, NodeExecutor, NodeHooks, NodePlan, NodeRequest, NodeResult } from "@calcite/contract";

export type Script = (nodeId: string, req: NodeRequest) => NodeResult | Promise<NodeResult>;

export interface ManagedTempContext {
  after(fn: () => void): void;
}

/**
 * Create an isolated temporary directory that is automatically deleted in `t.after(...)`
 * so tests never leak sandbox folders into `%TEMP%`.
 */
export function createManagedTempDir(t: ManagedTempContext, prefix = "calcite-test-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

export class ScriptExecutor implements NodeExecutor {
  readonly nodeId: string;
  readonly calls: NodeRequest[] = [];
  private readonly script: Script;

  constructor(node: NodePlan, script: Script) {
    this.nodeId = node.id;
    this.script = script;
  }

  async execute(req: NodeRequest): Promise<NodeResult> {
    this.calls.push(req);
    return this.script(this.nodeId, req);
  }

  async reset(): Promise<void> {}
  refresh(): void {}
  dispose(): void {}
}

/** 执行器工厂：按 nodeId 分派到同一套脚本。 */
export function scriptFactory(script: Script): (node: NodePlan, hooks: NodeHooks) => Promise<NodeExecutor> {
  return async (node) => new ScriptExecutor(node, script);
}

/** 最简单的 white → engineer → black。 */
export function linearGraph(overrides: Partial<GraphDef> = {}): GraphDef {
  return {
    id: "linear",
    name: "线性",
    maxLoopCount: 3,
    nodes: {
      source: {
        id: "source",
        kind: "white",
        persona: "输入源",
        white: { defaultContent: "任务" },
      },
      worker: { id: "worker", kind: "engineer", persona: "工人", tools: [] },
      sink: { id: "sink", kind: "black", persona: "输出", black: { outputPath: "out.txt" } },
    },
    edges: {
      e1: { id: "e1", from: "source", to: "worker", required: true },
      e2: { id: "e2", from: "worker", to: "sink", required: true },
    },
    ...overrides,
  };
}
