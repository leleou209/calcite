/**
 * 恢复测试（确定性，无 LLM）：
 *   阶段 crash  ：跑到 inspector 首次判 REJECT 时进程硬退出（模拟崩溃）
 *   阶段 resume ：用同一 runId + 同一 RunStore 恢复，应续跑并完成
 *
 * 用法：
 *   node src/recover-test.ts crash
 *   node src/recover-test.ts resume
 */
import { join } from "node:path";
import { rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { GraphDef, NodeExecutor, NodePlan, NodeRequest, NodeResult } from "@calcite/contract";
import { FileArtifactStore } from "@calcite/artifacts";
import { MessageFlowRuntime } from "@calcite/runtime";
import { RunStore } from "@calcite/store";

const workspace = join(process.cwd(), ".calcite-work", "recover-test");
const runId = "run-recover-fixed";
const phase = process.argv[2] ?? "crash";

const graph: GraphDef = {
  id: "recover-demo",
  name: "恢复测试",
  maxLoopCount: 3,
  nodes: {
    source: {
      id: "source",
      kind: "white",
      persona: "输入源",
      white: { defaultContent: "写一句关于清晨的句子。" },
    },
    writer: { id: "writer", kind: "engineer", persona: "工程师", tools: [] },
    checker: { id: "checker", kind: "inspector", persona: "验收员", tools: [] },
    sink: { id: "sink", kind: "black", persona: "输出", black: { outputPath: "outputs/recover.txt" } },
  },
  edges: {
    e1: { id: "e1", from: "source", to: "writer", required: true },
    e2: { id: "e2", from: "writer", to: "checker", required: true },
    e3: { id: "e3", from: "checker", to: "writer", required: true, annotation: "reject" },
    e4: { id: "e4", from: "checker", to: "sink", required: true },
  },
};

class FakeExecutor implements NodeExecutor {
  readonly nodeId: string;
  constructor(node: NodePlan) {
    this.nodeId = node.id;
  }
  async execute(req: NodeRequest): Promise<NodeResult> {
    if (this.nodeId === "writer") {
      return { content: req.entry === 1 ? "初稿：清晨的阳光。" : "二稿：清晨的紫藤。" };
    }
    if (this.nodeId === "checker") {
      if (req.entry === 1) {
        if (phase === "crash") {
          console.log("[fake] inspector 首次判定后模拟崩溃（process.exit）");
          process.exit(1);
        }
        return { content: "不合格", verdict: "REJECT", reason: "没有紫藤" };
      }
      return { content: "通过", verdict: "PASS" };
    }
    return { content: req.input };
  }
  async reset(): Promise<void> {}
  refresh(): void {}
  dispose(): void {}
}

/*** 一条命令跑通：先崩溃，再恢复 ***/
if (phase === "both") {
  const self = fileURLToPath(import.meta.url);
  // 清掉上一次的运行目录，保证崩溃相从空白开始
  rmSync(join(workspace, "runs", runId), { recursive: true, force: true });
  rmSync(join(workspace, "artifacts"), { recursive: true, force: true });
  const crash = spawnSync(process.execPath, [self, "crash"], { stdio: "inherit" });
  if (crash.status !== 0 && crash.status !== 1) process.exit(crash.status ?? 1);
  const resume = spawnSync(process.execPath, [self, "resume"], { stdio: "inherit" });
  process.exit(resume.status ?? 1);
}

async function main() {
  const store = new RunStore(join(workspace, "runs", runId), runId);
  const rt = new MessageFlowRuntime({
    graph,
    store,
    runId,
    resume: phase === "resume",
    artifacts: new FileArtifactStore(join(workspace, "artifacts")),
    createExecutor: async (node, _hooks) => new FakeExecutor(node),
  });

  const cp = store.latestCheckpoint();
  console.log(`[${phase}] 运行前检查点:`, cp ? `seq=${cp.seq} status=${cp.state.status}` : "(无)");
  const report = await rt.run();
  console.log(`[${phase}] 状态=${report.status} 循环=${JSON.stringify(report.loops)}`);
  console.log(`[${phase}] 产物=${JSON.stringify(report.outputs)}`);
}

main().catch((err) => {
  console.error("RECOVER TEST FAILED:", err);
  process.exit(1);
});
