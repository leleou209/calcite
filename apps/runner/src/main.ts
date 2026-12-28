/**
 * @calcite/runner —— headless 运行器：图 JSON → 版本/快照 → 编译 → 运行时 → 事件/报告
 *
 * 用法：
 *   node src/main.ts <graph.json> [--workspace <dir>] [--agent-dir <dir>]
 *                      [--provider <id>] [--model <id>] [--run-id <id>]
 *                      [--resume] [--list-versions]
 *                      [--preflight <问题>]（可重复，开工前澄清）
 */
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { GraphDef } from "@calcite/contract";
import { FileArtifactStore } from "@calcite/artifacts";
import { PiNodeExecutor } from "@calcite/node-agent";
import { LocalSupervisor, MessageFlowRuntime, resolveExplicitLimits, resolveLimits } from "@calcite/runtime";
import { GraphStore, RunStore } from "@calcite/store";
import { createPreflight, PreflightGate, SupervisionStore } from "@calcite/supervision";

function parseArgs(argv: string[]): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a?.startsWith("--")) {
      const key = a.slice(2);
      const val = argv[++i] ?? "";
      const prev = out[key];
      if (prev === undefined) out[key] = val;
      else if (Array.isArray(prev)) prev.push(val);
      else out[key] = [prev, val];
    } else if (!out._) out._ = a;
  }
  return out;
}

function str(args: Record<string, string | string[]>, key: string): string | undefined {
  const v = args[key];
  if (v === undefined) return undefined;
  return Array.isArray(v) ? (v[0] ?? "") : v;
}

function makeRunId(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `run-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${Math.random().toString(36).slice(2, 6)}`;
}

export function resolveRunnerAgentDir(
  args: Record<string, string | string[]>,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  return resolve(
    str(args, "agent-dir") ??
      str(args, "agentDir") ??
      env.CALCITE_AGENT_DIR ??
      join(home, ".calcite", "agent"),
  );
}

async function main() {
  const argv = process.argv.slice(2);
  // v2 模式：独立 CLI（不读 v1 graph.json / 不依赖 pi 模型）。
  if (argv.includes("--v2")) {
    const { runV2Cli } = await import("./v2-cli.ts");
    process.exit(await runV2Cli(argv));
  }
  const args = parseArgs(argv);
  const workspace = resolve(str(args, "workspace") ?? join(process.cwd(), ".calcite-work"));
  const agentDir = resolveRunnerAgentDir(args);
  const graphStore = new GraphStore(join(workspace, "graphs"));

  const listVersionsOf = str(args, "list-versions");
  if (listVersionsOf) {
    console.log(JSON.stringify(graphStore.listVersions(listVersionsOf), null, 2));
    return;
  }

  const graphPath = str(args, "_");
  if (!graphPath || !existsSync(graphPath)) {
    console.error("用法: node src/main.ts <graph.json> [--workspace <dir>] [--run-id <id>] [--resume]");
    process.exit(1);
  }
  const graph = JSON.parse(readFileSync(graphPath, "utf8")) as GraphDef;

  // 图版本 + 运行启动快照
  const version = graphStore.save(graph, "runner save");
  const runId = str(args, "run-id") || makeRunId();
  graphStore.snapshotRun(graph.id, runId, graph);

  const provider = str(args, "provider") ?? process.env.PI_PROVIDER ?? "cc-switch-longcat";
  const modelId = str(args, "model") ?? process.env.PI_MODEL ?? "LongCat-2.5";
  const runtime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: join(agentDir, "models.json"),
  });
  const model = runtime.getModel(provider, modelId);
  if (!model) throw new Error(`模型未解析：${provider}/${modelId}`);

  const store = new RunStore(join(workspace, "runs", runId), runId);
  const artifacts = new FileArtifactStore(join(workspace, "artifacts"));
  // 图级配置优先；env 只在显式给出时覆盖（避免默认值静默盖掉图里的声明）。
  const fullLimits = resolveLimits(process.env);
  const limits = resolveExplicitLimits(process.env);

  // 监督器：默认自动应答（无人值守）；加 --ask 可改为挂起等待（供 RPC 应答）。
  const autoAnswer = args.ask === undefined;
  const supervisor = new LocalSupervisor(
    autoAnswer
      ? (q) => {
          console.log(`[supervise] ${q.nodeId} 提问：「${q.text}」→ 自动应答（默认）`);
          return "（自动应答）请按最合理的方式继续，并在产出中说明该假设。";
        }
      : undefined,
  );

  // 预检门：开工前澄清（可重复 --preflight），问答落监督存储。
  const pfArg = args.preflight;
  const pfQuestions = Array.isArray(pfArg) ? pfArg : pfArg ? [pfArg] : [];
  if (pfQuestions.length > 0) {
    const supervision = new SupervisionStore(join(workspace, "supervision"));
    const pf = createPreflight(graph.id, pfQuestions);
    supervision.savePreflight(pf);
    const answered = await new PreflightGate(supervisor).run(pf);
    supervision.savePreflight(answered);
    console.log(`[preflight] ${answered.questions.map((q) => `${q.id}=${q.answer}`).join(" | ")}`);
    if (answered.status !== "answered") {
      console.error("[preflight] 仍有问题未答，拒绝开工（不静默放行）");
      process.exit(2);
    }
  }

  const rt = new MessageFlowRuntime({
    graph,
    store,
    artifacts,
    limits,
    runId,
    resume: args.resume === "true" || args.resume === "",
    supervisor,
    createExecutor: (node, hooks) =>
      PiNodeExecutor.create({ node, cwd: workspace, agentDir, modelRuntime: runtime, model, workspace, hooks }),
  });

  console.log(
    `[calcite] 图 ${rt.getPlan().graphId} · 版本 v${version} · 运行 ${runId}\n` +
    `[calcite] ${rt.getPlan().nodes.length} 节点 · 阶段 ${JSON.stringify(rt.getPlan().stages)} · maxLoopCount=${rt.getPlan().maxLoopCount} · 上限 ${JSON.stringify(fullLimits)}`,
  );

  const report = await rt.run();

  console.log("\n──────── 事件 ────────");
  for (const e of report.events) {
    const who = e.nodeId ? ` ${e.nodeId}` : "";
    const extra = e.data ? " " + JSON.stringify(e.data) : "";
    console.log(`${String(e.seq).padStart(3)} ${e.type}${who}${extra}`);
  }
  console.log("\n──────── 报告 ────────");
  console.log("状态:", report.status);
  console.log("产物:", JSON.stringify(report.outputs));
  console.log("循环:", JSON.stringify(report.loops));
  console.log("落盘:", store.dir);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error("RUN FAILED:", err);
    process.exit(1);
  });
}
