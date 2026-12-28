/**
 * @calcite/runner v2 CLI —— 基于 `MessageFlowRuntimeV2` 的 headless 运行入口。
 *
 * 用法：
 *   node apps/runner/src/main.ts --v2 --workspace <dir> --graph <graphId>
 *        [--branch <id>] [--mode full|dirty_only|replay_from_node|run_single_node|run_to_node]
 *        [--from-node <uid>] [--rollback-workspace] [--goal <text>] [--max-usd <n>]
 *        [--agent-dir <dir>] [--provider <id>] [--model <id>]
 *
 * 退出码：0 completed / 1 failed / 2 blocked 或参数错误。
 */
import { homedir } from "node:os";
import { resolve, join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { CostBudget, PartialExecTarget, RunGoal } from "@calcite/contract";
import { PrefabRegistry } from "@calcite/prefab";
import { GraphPackageStore } from "@calcite/graph";
import { SlotArchiveStore } from "@calcite/archive";
import { createWorkspaceVcs } from "@calcite/vcs";
import { DefaultExecutorFactoryV2 } from "@calcite/node-agent";
import {
  MessageFlowRuntimeV2,
  type RuntimeV2Deps,
} from "@calcite/runtime";

const MODES = new Set([
  "full",
  "dirty_only",
  "replay_from_node",
  "run_single_node",
  "run_to_node",
]);

interface CliOptions {
  workspace: string;
  graphId: string;
  branch: string;
  mode: string;
  fromNode?: string;
  rollbackWorkspace: boolean;
  goal?: string;
  maxUsd?: number;
  agentDir: string;
  provider?: string;
  model?: string;
}

/** 极简 flag 解析：`--v2` / `--rollback-workspace` 为布尔，其余必须带值。 */
export function parseV2Args(argv: string[]): CliOptions {
  const flags = new Set<string>();
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    if (key === "v2" || key === "rollback-workspace") {
      flags.add(key);
      continue;
    }
    const value = argv[++i];
    if (value === undefined) throw new Error(`参数 --${key} 缺少值`);
    values.set(key, value);
  }

  const workspace = resolve(values.get("workspace") ?? process.cwd());
  const graphId = values.get("graph");
  if (!graphId) throw new Error("必须提供 --graph <graphId>");
  const mode = values.get("mode") ?? "full";
  if (!MODES.has(mode)) {
    throw new Error(`未知 --mode '${mode}'，可选：${[...MODES].join(" / ")}`);
  }
  const fromNode = values.get("from-node");
  if (mode === "replay_from_node" || mode === "run_single_node" || mode === "run_to_node") {
    if (!fromNode) throw new Error(`--mode ${mode} 必须提供 --from-node <uid>`);
  }

  let maxUsd: number | undefined;
  const maxUsdRaw = values.get("max-usd");
  if (maxUsdRaw !== undefined) {
    maxUsd = Number(maxUsdRaw);
    if (!Number.isFinite(maxUsd) || maxUsd < 0) {
      throw new Error(`--max-usd 必须是非负有限数：${maxUsdRaw}`);
    }
  }

  return {
    workspace,
    graphId,
    branch: values.get("branch") ?? "main",
    mode,
    ...(fromNode !== undefined ? { fromNode } : {}),
    rollbackWorkspace: flags.has("rollback-workspace"),
    ...(values.get("goal") !== undefined ? { goal: values.get("goal")! } : {}),
    ...(maxUsd !== undefined ? { maxUsd } : {}),
    agentDir: resolve(
      values.get("agent-dir") ?? process.env.CALCITE_AGENT_DIR ?? join(homedir(), ".calcite", "agent"),
    ),
    ...(values.get("provider") !== undefined ? { provider: values.get("provider")! } : {}),
    ...(values.get("model") !== undefined ? { model: values.get("model")! } : {}),
  };
}

function buildTarget(opts: CliOptions): PartialExecTarget {
  switch (opts.mode) {
    case "full":
      return { mode: "full" };
    case "dirty_only":
      return { mode: "dirty_only" };
    case "replay_from_node":
      return {
        mode: "replay_from_node",
        nodeUid: opts.fromNode!,
        ...(opts.rollbackWorkspace ? { rollbackWorkspace: true } : {}),
      };
    case "run_single_node":
      return { mode: "run_single_node", nodeUid: opts.fromNode! };
    case "run_to_node":
      return { mode: "run_to_node", nodeUid: opts.fromNode! };
    default:
      throw new Error(`未知运行模式：${opts.mode}`);
  }
}

/** 运行 v2 CLI，返回进程退出码。 */
export async function runV2Cli(argv: string[]): Promise<number> {
  const opts = parseV2Args(argv);

  const prefabRegistry = new PrefabRegistry({ workspaceDir: opts.workspace });
  prefabRegistry.loadAll();
  const graphStore = new GraphPackageStore(opts.workspace);
  const topology = graphStore.loadTopology(opts.graphId);
  if (!topology) {
    throw new Error(`图包不存在：${opts.workspace}/.calcite/graphs/${opts.graphId}`);
  }

  const vcs = await createWorkspaceVcs(opts.workspace);
  const archive = new SlotArchiveStore({ workspaceDir: opts.workspace, vcs });

  let factory: DefaultExecutorFactoryV2;
  if (opts.provider !== undefined && opts.model !== undefined) {
    const modelRuntime = await ModelRuntime.create({
      authPath: join(opts.agentDir, "auth.json"),
      modelsPath: join(opts.agentDir, "models.json"),
    });
    const model = modelRuntime.getModel(opts.provider, opts.model);
    if (!model) throw new Error(`模型未解析：${opts.provider}/${opts.model}`);
    factory = new DefaultExecutorFactoryV2({
      agentDir: opts.agentDir,
      modelRuntime,
      model,
    });
  } else {
    factory = new DefaultExecutorFactoryV2({});
  }

  const budget: CostBudget | undefined =
    opts.maxUsd !== undefined ? { maxUsd: opts.maxUsd } : undefined;
  const goal: RunGoal | undefined =
    opts.goal !== undefined ? { text: opts.goal, source: "user_supplied" } : undefined;

  const deps: RuntimeV2Deps = {
    topology,
    prefabs: prefabRegistry,
    archive,
    vcs,
    executors: factory,
  };
  const runtime = new MessageFlowRuntimeV2(deps);
  const report = await runtime.run({
    graphId: opts.graphId,
    branchId: opts.branch,
    target: buildTarget(opts),
    ...(goal !== undefined ? { goal } : {}),
    ...(budget !== undefined ? { budget } : {}),
  });

  // 本次运行的真实花费（按 runId 汇总全部留档轮次，含 REJECT 回流）。
  let totalUsd = 0;
  for (const uid of Object.keys(runtime.getPlan().nodes)) {
    for (const record of archive.listEntries(opts.graphId, opts.branch, uid)) {
      if (record.runId !== report.runId) continue;
      totalUsd += record.cost?.estimatedUsd ?? 0;
    }
  }

  const summary = {
    status: report.status,
    runId: report.runId,
    branchId: report.branchId,
    totalUsd,
    nodeStatuses: report.nodeStatuses,
  };
  console.log(JSON.stringify(summary, null, 2));

  return report.status === "completed" ? 0 : report.status === "blocked" ? 2 : 1;
}
