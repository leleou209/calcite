/**
 * M4 收口 —— 真实 `git init` 仓库 × `GitShadowVcs` × `MessageFlowRuntimeV2`
 * × `ScriptNodeExecutor` 端到端联合测试。
 *
 * 场景 1：写坏代码 → 局部重做 + 字节级回滚 → 真实脚本单测通过 → 主 Git 零污染。
 * 场景 2：并行 Worktree 隔离（无冲突自动合回 / 同文件冲突不覆盖主工作区）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  CompiledNodePlan,
  EdgeDefV2,
  ExecutorCreateContextV2,
  ExecutorFactoryV2,
  GraphTopologyDef,
  NodeExecutorV2,
  NodeInstanceDef,
  NodeRequestV2,
  NodeResultV2,
} from "@calcite/contract";
import { BUILTIN_PREFABS, PrefabRegistry } from "@calcite/prefab";
import { SlotArchiveStore } from "@calcite/archive";
import { FileArtifactStore } from "@calcite/artifacts";
import { ScriptNodeExecutor } from "@calcite/node-agent";
import { MessageFlowRuntimeV2, type RuntimeV2Supervisor } from "@calcite/runtime";
import { createWorkspaceVcs } from "@calcite/vcs";
import { GraphPackageStore } from "@calcite/graph";
import { parseV2Args, runV2Cli } from "../../apps/runner/src/v2-cli.ts";

// ═══════════════════════════════════════════════════════════
// 夹具
// ═══════════════════════════════════════════════════════════

const PREFAB_PRIMITIVE = new Map(BUILTIN_PREFABS.map((def) => [def.id, def.primitive]));

function prefabNode(
  uid: string,
  prefabId: string,
  extra: Partial<NodeInstanceDef> = {},
): NodeInstanceDef {
  return {
    uid,
    primitive: PREFAB_PRIMITIVE.get(prefabId) ?? "worker",
    prefabId,
    syncedPrefabVersion: 1,
    overrides: {},
    lifecycle: "active",
    execMode: "active",
    ...extra,
  };
}

function edge(
  id: string,
  from: string,
  to: string,
  kind: EdgeDefV2["kind"] = "required",
): EdgeDefV2 {
  return { id, from, to, kind, enabled: true };
}

function topology(id: string, nodes: NodeInstanceDef[], edges: EdgeDefV2[]): GraphTopologyDef {
  return {
    schemaVersion: 2,
    id,
    name: id,
    profileTags: [],
    version: 1,
    maxLoopCount: 2,
    blackboard: {},
    nodes: Object.fromEntries(nodes.map((node) => [node.uid, node])),
    edges: Object.fromEntries(edges.map((item) => [item.id, item])),
  };
}

type Handler = (req: NodeRequestV2) => NodeResultV2 | Promise<NodeResultV2>;

class TestFactory implements ExecutorFactoryV2 {
  readonly handlers = new Map<string, Handler>();
  readonly cwds = new Map<string, string[]>();

  on(uid: string, handler: Handler): void {
    this.handlers.set(uid, handler);
  }

  async create(node: CompiledNodePlan, ctx: ExecutorCreateContextV2): Promise<NodeExecutorV2> {
    if (node.primitive === "script") {
      return new ScriptNodeExecutor(node, { runId: ctx.runId, branchId: ctx.branchId });
    }
    return {
      nodeUid: node.uid,
      execute: async (req: NodeRequestV2) => {
        this.cwds.set(node.uid, [...(this.cwds.get(node.uid) ?? []), req.cwd]);
        const handler = this.handlers.get(node.uid);
        if (!handler) throw new Error(`缺少 mock handler：${node.uid}`);
        return handler(req);
      },
      reset: async () => undefined,
      refresh: () => undefined,
      dispose: () => undefined,
    };
  }
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/** 真 `git init` 临时仓库：初始 app.txt（GOOD\n）与 shared.txt（ORIGINAL\n）已提交。 */
function initRepo(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `calcite-${prefix}-`));
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "calcite-test@example.com"]);
  git(dir, ["config", "user.name", "Calcite Test"]);
  writeFileSync(join(dir, ".gitignore"), ".calcite/\nartifacts/\n", "utf8");
  writeFileSync(join(dir, "app.txt"), Buffer.from("GOOD\n"));
  writeFileSync(join(dir, "shared.txt"), Buffer.from("ORIGINAL\n"));
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-m", "init"]);
  return dir;
}

function makeHarness(workspaceDir: string): {
  prefabs: PrefabRegistry;
  archive: SlotArchiveStore;
  artifacts: FileArtifactStore;
  factory: TestFactory;
} {
  const prefabs = new PrefabRegistry({ workspaceDir });
  prefabs.loadAll();
  return {
    prefabs,
    archive: new SlotArchiveStore({ workspaceDir }),
    artifacts: new FileArtifactStore(join(workspaceDir, "artifacts")),
    factory: new TestFactory(),
  };
}

// ═══════════════════════════════════════════════════════════
// 场景 1：局部重做 + 字节级磁盘回滚 + 真实脚本单测
// ═══════════════════════════════════════════════════════════

test("场景1：写坏 app.txt → replay_from_node 回滚字节 → ScriptNodeExecutor PASS → 主 Git 零污染", async () => {
  const dir = initRepo("v2-rollback");
  try {
    const { prefabs, archive, artifacts, factory } = makeHarness(dir);
    const vcs = await createWorkspaceVcs(dir);
    assert.equal(vcs.kind, "git");

    const validator = [
      "node -e \"const fs=require('fs');",
      "const b=fs.readFileSync('app.txt');",
      "const ok=b.equals(Buffer.from('GOOD\\n'));",
      "if(ok)console.log('VERIFIED');",
      "process.exit(ok?0:1)\"",
    ].join("");

    const graph = topology(
      "rollback",
      [
        prefabNode("src", "builtin:source-task", {
          overrides: { source: { defaultContent: "TASK" } },
        }),
        prefabNode("writer", "builtin:engineer"),
        prefabNode("test_script", "builtin:script-test", {
          overrides: { script: { command: validator, timeoutMs: 60_000 } },
        }),
        prefabNode("snk", "builtin:sink-artifact"),
      ],
      [
        edge("e1", "src", "writer"),
        edge("e2", "writer", "test_script"),
        edge("e3", "test_script", "snk"),
      ],
    );

    const initialBytes = readFileSync(join(dir, "app.txt"));
    let writerCalls = 0;
    let seenOnRepair: Buffer | undefined;
    factory.on("writer", (req) => {
      writerCalls++;
      if (writerCalls === 1) {
        // 故意写坏：混合换行 + 错误内容。
        writeFileSync(join(req.cwd, "app.txt"), Buffer.from("BAD\r\nCONTENT\n"));
        return { content: "wrote-bad" };
      }
      // 第二轮必须先看到「回滚后的初始字节」，再写回正确内容。
      seenOnRepair = readFileSync(join(req.cwd, "app.txt"));
      writeFileSync(join(req.cwd, "app.txt"), Buffer.from("GOOD\n"));
      return { content: "fixed" };
    });

    const headBefore = git(dir, ["rev-parse", "HEAD"]);
    const logBefore = git(dir, ["log", "--oneline"]);

    // 第 1 轮：writer 写坏 → 脚本退出码 1 → REJECT → 无 reject 边 → 整跑 failed。
    const first = await new MessageFlowRuntimeV2({
      topology: graph,
      prefabs,
      archive,
      vcs,
      artifacts,
      executors: factory,
    }).run({ graphId: graph.id, branchId: "main", target: { mode: "full" } });
    assert.equal(first.status, "failed");
    assert.equal(writerCalls, 1);
    assert.deepEqual(readFileSync(join(dir, "app.txt")), Buffer.from("BAD\r\nCONTENT\n"));

    // 第 2 轮：replay_from_node(writer) + 真实磁盘回滚。
    const second = await new MessageFlowRuntimeV2({
      topology: graph,
      prefabs,
      archive,
      vcs,
      artifacts,
      executors: factory,
    }).run({
      graphId: graph.id,
      branchId: "main",
      target: { mode: "replay_from_node", nodeUid: "writer", rollbackWorkspace: true },
    });

    assert.equal(second.status, "completed");
    assert.ok(second.events.some((event) => event.type === "workspace_rolled_back"));
    assert.ok(seenOnRepair, "writer 第二轮必须执行");
    assert.deepEqual(seenOnRepair, initialBytes, "回滚必须恢复初始字节（含换行原样）");
    assert.deepEqual(readFileSync(join(dir, "app.txt")), Buffer.from("GOOD\n"));

    const artifact = join(dir, "artifacts", "output.md");
    assert.equal(existsSync(artifact), true, "sink 必须真实落盘");
    assert.equal(readFileSync(artifact, "utf8"), "VERIFIED\n");

    // 主 Git 零污染：HEAD / log / 暂存区 / stash 纹丝不动，.calcite 不出现在 status。
    assert.equal(git(dir, ["rev-parse", "HEAD"]), headBefore);
    assert.equal(git(dir, ["log", "--oneline"]), logBefore);
    assert.equal(git(dir, ["diff", "--cached", "--name-only"]), "");
    assert.equal(git(dir, ["stash", "list"]), "");
    assert.ok(!git(dir, ["status", "--porcelain"]).includes(".calcite"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ═══════════════════════════════════════════════════════════
// 场景 2：并行 Worktree 隔离 / 冲突保护
// ═══════════════════════════════════════════════════════════

function worktreeGraph(id: string): GraphTopologyDef {
  const overrides = { workspaceIsolation: "worktree" as const, snapshotBeforeRun: false };
  return topology(
    id,
    [
      prefabNode("src", "builtin:source-task", {
        overrides: { source: { defaultContent: "TASK" } },
      }),
      prefabNode("A", "builtin:engineer", { overrides }),
      prefabNode("B", "builtin:engineer", { overrides }),
      prefabNode("snk", "builtin:sink-artifact"),
    ],
    [
      edge("e1", "src", "A"),
      edge("e2", "src", "B"),
      edge("e3", "A", "snk"),
      edge("e4", "B", "snk"),
    ],
  );
}

test("场景2A：并行写不同文件 → 独立 Worktree 自动合回，主工作区双文件落盘且 Worktree 清理干净", async () => {
  const dir = initRepo("v2-worktree-ok");
  try {
    const { prefabs, archive, factory } = makeHarness(dir);
    const vcs = await createWorkspaceVcs(dir);
    const graph = worktreeGraph("wt-ok");

    factory.on("A", (req) => {
      writeFileSync(join(req.cwd, "a.txt"), "A-data\n", "utf8");
      return { content: "A done" };
    });
    factory.on("B", (req) => {
      writeFileSync(join(req.cwd, "b.txt"), "B-data\n", "utf8");
      return { content: "B done" };
    });

    const report = await new MessageFlowRuntimeV2({
      topology: graph,
      prefabs,
      archive,
      vcs,
      executors: factory,
    }).run({ graphId: graph.id, branchId: "main", target: { mode: "full" } });

    assert.equal(report.status, "completed");
    assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "A-data\n");
    assert.equal(readFileSync(join(dir, "b.txt"), "utf8"), "B-data\n");

    const cwdsA = factory.cwds.get("A") ?? [];
    const cwdsB = factory.cwds.get("B") ?? [];
    assert.equal(cwdsA.length, 1);
    assert.equal(cwdsB.length, 1);
    assert.ok(cwdsA[0].includes(`${join(".calcite", "worktrees")}`), "A 必须在 Worktree 内执行");
    assert.ok(cwdsB[0].includes(`${join(".calcite", "worktrees")}`), "B 必须在 Worktree 内执行");
    assert.notEqual(cwdsA[0], cwdsB[0], "两个并行写节点必须使用不同 Worktree");

    const worktreesRoot = join(dir, ".calcite", "worktrees");
    assert.equal(
      existsSync(worktreesRoot) ? readdirSync(worktreesRoot).length : 0,
      0,
      "成功合并后 Worktree 必须全部清理（无 EBUSY 残留）",
    );
    assert.ok(!git(dir, ["worktree", "list", "--porcelain"]).includes(".calcite/worktrees"));
    assert.ok(!git(dir, ["status", "--porcelain"]).includes(".calcite"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("场景2B：并行改同一文件 → worktree_merge_conflict 挂起 supervisor，主工作区不被静默覆盖", async () => {
  const dir = initRepo("v2-worktree-conflict");
  try {
    const { prefabs, archive, factory } = makeHarness(dir);
    const vcs = await createWorkspaceVcs(dir);
    const graph = worktreeGraph("wt-conflict");

    factory.on("A", (req) => {
      writeFileSync(join(req.cwd, "shared.txt"), "A-version\n", "utf8");
      return { content: "A done" };
    });
    factory.on("B", (req) => {
      writeFileSync(join(req.cwd, "shared.txt"), "B-version\n", "utf8");
      return { content: "B done" };
    });

    const conflictCalls: Array<{ nodeUid: string; conflicts: string[] }> = [];
    const supervisor: RuntimeV2Supervisor = {
      ask: async () => "",
      askConflictResolution: async (req) => {
        conflictCalls.push({ nodeUid: req.nodeUid, conflicts: req.conflicts });
      },
    };

    const report = await new MessageFlowRuntimeV2({
      topology: graph,
      prefabs,
      archive,
      vcs,
      executors: factory,
      supervisor,
    }).run({ graphId: graph.id, branchId: "main", target: { mode: "full" } });

    const conflictEvent = report.events.find((event) => event.type === "worktree_merge_conflict");
    assert.ok(conflictEvent, "必须发出 worktree_merge_conflict");
    assert.equal(conflictCalls.length, 1);
    assert.ok(conflictCalls[0].conflicts.includes("shared.txt"));

    const loser = conflictEvent.nodeId;
    assert.ok(loser === "A" || loser === "B");
    const winner = loser === "A" ? "B" : "A";
    const mainContent = readFileSync(join(dir, "shared.txt"), "utf8");
    assert.equal(
      mainContent,
      winner === "A" ? "A-version\n" : "B-version\n",
      "主工作区必须保留先成功合并的版本，冲突方不得静默覆盖",
    );
    assert.notEqual(
      mainContent,
      loser === "A" ? "A-version\n" : "B-version\n",
      "冲突方内容绝不能被静默写入主工作区",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ═══════════════════════════════════════════════════════════
// CLI 参数解析（--v2）
// ═══════════════════════════════════════════════════════════

test("v2 CLI：script-only 图真实跑通并输出 JSON 摘要", async () => {
  const dir = mkdtempSync(join(tmpdir(), "calcite-v2-cli-"));
  const originalLog = console.log;
  const logs: string[] = [];
  try {
    const graph = topology(
      "cli-g",
      [
        prefabNode("src", "builtin:source-task", {
          overrides: { source: { defaultContent: "TASK" } },
        }),
        prefabNode("run", "builtin:script-test", {
          overrides: {
            script: { command: "node -e \"console.log('cli-ok')\"", timeoutMs: 60_000 },
          },
        }),
        prefabNode("snk", "builtin:sink-artifact"),
      ],
      [edge("e1", "src", "run"), edge("e2", "run", "snk")],
    );
    new GraphPackageStore(dir).commitVersion(graph, { timestamp: 1 });

    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
    const code = await runV2Cli(["--v2", "--workspace", dir, "--graph", "cli-g"]);
    console.log = originalLog;

    assert.equal(code, 0);
    const summary = JSON.parse(logs.join("\n")) as {
      status: string;
      branchId: string;
      totalUsd: number;
      nodeStatuses: Record<string, string>;
    };
    assert.equal(summary.status, "completed");
    assert.equal(summary.branchId, "main");
    assert.equal(typeof summary.totalUsd, "number");
    assert.equal(summary.nodeStatuses.run, "complete");
  } finally {
    console.log = originalLog;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("v2 CLI：参数解析 / 模式校验 / rollback 开关", () => {
  const opts = parseV2Args([
    "--v2",
    "--workspace",
    ".",
    "--graph",
    "g1",
    "--branch",
    "br-1",
    "--mode",
    "replay_from_node",
    "--from-node",
    "writer",
    "--rollback-workspace",
    "--goal",
    "修复代码",
    "--max-usd",
    "2.5",
  ]);
  assert.equal(opts.graphId, "g1");
  assert.equal(opts.branch, "br-1");
  assert.equal(opts.mode, "replay_from_node");
  assert.equal(opts.fromNode, "writer");
  assert.equal(opts.rollbackWorkspace, true);
  assert.equal(opts.goal, "修复代码");
  assert.equal(opts.maxUsd, 2.5);

  assert.throws(() => parseV2Args(["--v2", "--graph", "g1", "--mode", "replay_from_node"]));
  assert.throws(() => parseV2Args(["--v2", "--graph", "g1", "--mode", "bogus"]));
  assert.throws(() => parseV2Args(["--v2"]));
});
