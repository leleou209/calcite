/**
 * @calcite/copilot 单元测试（零 LLM 确定性）。
 *
 * 覆盖：
 * - 上下文压缩（不含冗长 persona，单条预制件 ≤240 字节）；
 * - P0-06 工具隔离：白名单严格 4 个，越权立即抛错；
 * - P1-37：validate_ops 对 suggestedPrefabs 的内存预演闭环（不写盘）；
 * - 2 轮自修复闭环（Round 1 非法 → 回喂 → Round 2 修复通过）；
 * - 2 轮仍失败如实携带 diagnostics 返回。
 *
 * —— 小P（M5 · @calcite/copilot）
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GraphOp, NodePrefabDef } from "@calcite/contract";
import { GraphEditor, GraphPackageStore } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import {
  assertCopilotToolAllowlist,
  buildCopilotContext,
  buildCopilotTools,
  COPILOT_TOOL_NAMES,
  CopilotModelUnavailableError,
  GraphCopilotService,
  GRAPH_OP_SPEC,
  InMemoryProposalSink,
  isValidGraphOps,
  PiSessionRunner,
  type CopilotSession,
  type CreateCopilotSessionDeps,
  type SessionRunner,
} from "@calcite/copilot";

// ─────────────────────────────────────────────────────────────
// 夹具
// ─────────────────────────────────────────────────────────────

interface Env {
  workspaceDir: string;
  store: GraphPackageStore;
  prefabs: PrefabRegistry;
  editor: GraphEditor;
  cleanup: () => void;
}

async function makeEnv(): Promise<Env> {
  const workspaceDir = mkdtempSync(join(tmpdir(), "calcite-copilot-"));
  const prefabs = new PrefabRegistry({ workspaceDir });
  prefabs.loadAll();
  const store = new GraphPackageStore(workspaceDir);
  const editor = new GraphEditor({ store, prefabs, now: () => 1_700_000_000_000 });
  const boot = await editor.apply("g", {
    baseVersion: 0,
    idempotencyKey: "boot",
    ops: [
      { op: "instantiate_prefab", uid: "src", prefabId: "builtin:source-task" },
      { op: "instantiate_prefab", uid: "eng", prefabId: "builtin:engineer" },
      { op: "add_edge", edge: { id: "e1", from: "src", to: "eng", kind: "required", enabled: true } },
    ],
  });
  assert.equal(boot.ok, true);
  return {
    workspaceDir,
    store,
    prefabs,
    editor,
    cleanup: () => rmSync(workspaceDir, { recursive: true, force: true }),
  };
}

/** 脚本化 runner：每轮 run 调用一次 submit_proposal（零 LLM 确定性）。 */
class ScriptedRunner implements SessionRunner {
  private readonly scripts: Array<{ summary: string; ops: GraphOp[] }>;
  private round = 0;
  readonly toolsSeen: string[][] = [];

  constructor(scripts: Array<{ summary: string; ops: GraphOp[] }>) {
    this.scripts = scripts;
  }

  get roundCount(): number {
    return this.round;
  }

  async createSession(deps: CreateCopilotSessionDeps): Promise<CopilotSession> {
    this.toolsSeen.push(deps.tools.map((t) => t.name));
    const tools = deps.tools;
    const scripts = this.scripts;
    const self = this;
    return {
      async run(_input: string) {
        const submit = tools.find((t) => t.name === "submit_proposal");
        assert.ok(submit, "必须提供 submit_proposal 工具");
        const script = scripts[Math.min(self.round, scripts.length - 1)];
        self.round += 1;
        await submit.execute(
          `call-${self.round}`,
          { summary: script.summary, ops: script.ops },
          undefined,
          undefined,
          undefined as never,
        );
      },
      getActiveToolNames: () => [...COPILOT_TOOL_NAMES],
      getLastAssistantText: () => "",
      async dispose() {},
    };
  }
}

const INVALID_EDGE_OPS: GraphOp[] = [
  {
    op: "add_edge",
    edge: { id: "bad", from: "nope", to: "nope2", kind: "required", enabled: true },
  },
];

const VALID_META_OPS: GraphOp[] = [{ op: "update_graph_meta", patch: { name: "修好了" } }];

const LONG_PERSONA = "你是资深 Rust 工程师".repeat(80);

// ─────────────────────────────────────────────────────────────
// 1. 上下文压缩
// ─────────────────────────────────────────────────────────────

test("上下文压缩：不含冗长 persona，单条预制件 ≤240 字节且名称/描述不残缺", async () => {
  const env = await makeEnv();
  try {
    env.prefabs.save({
      id: "ws:rust-engineer",
      name: "Rust 工程师",
      description: "擅长 Rust 与系统编程，注重安全与性能".repeat(20),
      icon: "🦀",
      primitive: "worker",
      category: "custom",
      defaults: {
        label: "Rust 工程师",
        persona: LONG_PERSONA,
        toolMode: "readwrite",
        tools: ["read", "write", "bash"],
      },
    });

    const ctx = buildCopilotContext("g", env.store, env.prefabs);
    const json = JSON.stringify(ctx);
    assert.ok(!json.includes(LONG_PERSONA), "严禁把冗长 persona 全文灌入上下文");
    assert.ok(ctx.graph, "图摘要存在");
    assert.equal(ctx.graph.id, "g");
    assert.equal(ctx.graph.version, 1);
    assert.deepEqual(ctx.graph.blackboardKeys, []);
    assert.deepEqual(ctx.graph.edges, [
      { id: "e1", from: "src", to: "eng", kind: "required", conditionRoute: undefined },
    ]);
    const src = ctx.graph.nodes.find((n) => n.uid === "src")!;
    assert.equal(src.prefabId, "builtin:source-task");
    assert.deepEqual(src.overridesKeys, []);
    for (const entry of ctx.prefabs) {
      assert.ok(
        Buffer.byteLength(JSON.stringify(entry), "utf8") <= 240,
        `单条预制件 JSON 超 240 字节：${entry.id}`,
      );
      assert.ok(entry.id.length > 0 && entry.primitive.length > 0);
      // 旧实现按 12 字节截断，中文名会被切成「文档 / 数」并丢失描述；此处防回归。
      assert.ok(!entry.name.includes("\uFFFD"), `名称出现替换字符：${entry.id} → ${entry.name}`);
      assert.ok(!/\s$/.test(entry.name), `名称尾巴残留空格：${entry.id} → ${entry.name}`);
      assert.ok(entry.oneLineDesc.length > 0, `一句话描述为空：${entry.id}`);
    }
  } finally {
    env.cleanup();
  }
});

// ─────────────────────────────────────────────────────────────
// 2. P0-06 工具隔离
// ─────────────────────────────────────────────────────────────

test("P0-06：Copilot 工具白名单严格 4 个，越权立即抛错", async () => {
  const env = await makeEnv();
  try {
    assert.deepEqual([...COPILOT_TOOL_NAMES], [
      "list_prefabs",
      "inspect_node",
      "validate_ops",
      "submit_proposal",
    ]);
    for (const forbidden of ["bash", "write", "edit", "read"] as const) {
      assert.ok(!(COPILOT_TOOL_NAMES as readonly string[]).includes(forbidden));
    }

    const tools = buildCopilotTools({
      graphId: "g",
      store: env.store,
      prefabs: env.prefabs,
      sink: new InMemoryProposalSink(),
      nextProposalId: () => "p1",
    });
    assert.deepEqual(tools.map((t) => t.name), [...COPILOT_TOOL_NAMES]);

    // 合法白名单不抛。
    assertCopilotToolAllowlist([...COPILOT_TOOL_NAMES]);
    // 任何越权工具立刻抛 CopilotSecurityError。
    assert.throws(
      () => assertCopilotToolAllowlist([...COPILOT_TOOL_NAMES, "bash"]),
      /越权工具/,
    );
    assert.throws(() => assertCopilotToolAllowlist(["read"]), /越权工具/);
    assert.throws(() => assertCopilotToolAllowlist(["write", "edit"]), /越权工具/);
  } finally {
    env.cleanup();
  }
});

// ─────────────────────────────────────────────────────────────
// 3. P1-37 内存预演闭环
// ─────────────────────────────────────────────────────────────

test("P1-37：validate_ops 用 suggestedPrefabs 内存预演通过，且不写盘", async () => {
  const env = await makeEnv();
  try {
    const suggested: NodePrefabDef = {
      id: "ws:rust-engineer",
      name: "Rust 工程师",
      description: "Rust 系统编程",
      icon: "🦀",
      primitive: "worker",
      category: "custom",
      version: 1,
      defaults: {
        label: "Rust 工程师",
        persona: "Rust 工程师",
        toolMode: "readwrite",
        tools: ["read", "write"],
      },
    };
    const ops: GraphOp[] = [
      { op: "instantiate_prefab", uid: "rust", prefabId: "ws:rust-engineer" },
    ];
    const sink = new InMemoryProposalSink();
    const tools = buildCopilotTools({
      graphId: "g",
      store: env.store,
      prefabs: env.prefabs,
      sink,
      nextProposalId: () => "p1",
    });
    const validate = tools.find((t) => t.name === "validate_ops")!;

    // 不带 suggestedPrefabs：引用新预制件应真实报 E09_missing_prefab。
    const without = await validate.execute("c0", { ops }, undefined, undefined, undefined as never);
    const withoutJson = JSON.parse((without.content[0] as { text: string }).text);
    assert.equal(withoutJson.ok, false);
    assert.ok(
      withoutJson.errors.some(
        (e: { code: string; message: string }) =>
          (e.code === "E09_missing_prefab" || e.code === "op_invalid") && e.message.includes("预制件"),
      ),
    );

    // 带 suggestedPrefabs：内存覆盖视图后应通过。
    const before = existsSync(env.prefabs.prefabsDirectory)
      ? readdirSync(env.prefabs.prefabsDirectory).sort()
      : [];
    const withSuggested = await validate.execute(
      "c1",
      { ops, suggestedPrefabs: [suggested] },
      undefined,
      undefined,
      undefined as never,
    );
    const withJson = JSON.parse((withSuggested.content[0] as { text: string }).text);
    assert.equal(withJson.ok, true, JSON.stringify(withJson));
    assert.deepEqual(withJson.errors, []);

    // 绝不写盘：base registry 与磁盘目录均无新预制件。
    assert.equal(env.prefabs.get("ws:rust-engineer"), undefined);
    const after = existsSync(env.prefabs.prefabsDirectory)
      ? readdirSync(env.prefabs.prefabsDirectory).sort()
      : [];
    assert.deepEqual(after, before);
  } finally {
    env.cleanup();
  }
});

// ─────────────────────────────────────────────────────────────
// 4. 2 轮自修复闭环
// ─────────────────────────────────────────────────────────────

test("自修复闭环：Round 1 非法 ops 自动回喂，Round 2 修复通过", async () => {
  const env = await makeEnv();
  try {
    const runner = new ScriptedRunner([
      { summary: "蓄意非法", ops: INVALID_EDGE_OPS },
      { summary: "已修复", ops: VALID_META_OPS },
    ]);
    const service = new GraphCopilotService({
      store: env.store,
      prefabs: env.prefabs,
      runner,
      now: () => 1_700_000_000_000,
    });
    const proposal = await service.proposeFromPrompt("g", "把图名改成修好了");
    assert.equal(runner.roundCount, 2, "应恰好执行 2 轮");
    assert.deepEqual(proposal.ops, VALID_META_OPS);
    assert.ok(proposal.diagnostics.every((d) => d.severity !== "error"));
    // 内核复验：ops 确实可应用。
    const recheck = env.editor.validate("g", proposal.ops);
    assert.equal(recheck.ok, true);
    // 会话只拿到 4 个受限工具。
    assert.deepEqual(runner.toolsSeen[0], [...COPILOT_TOOL_NAMES]);
  } finally {
    env.cleanup();
  }
});

test("自修复闭环：2 轮仍失败如实携带 diagnostics 返回，绝不落盘", async () => {
  const env = await makeEnv();
  try {
    const runner = new ScriptedRunner([
      { summary: "非法 v1", ops: INVALID_EDGE_OPS },
      { summary: "非法 v2", ops: INVALID_EDGE_OPS },
    ]);
    const service = new GraphCopilotService({
      store: env.store,
      prefabs: env.prefabs,
      runner,
      now: () => 1_700_000_000_000,
    });
    const proposal = await service.proposeRepair("g", [
      { code: "E02_unknown_node", severity: "error", message: "存在未知节点" },
    ]);
    assert.equal(runner.roundCount, 2);
    assert.ok(proposal.diagnostics.some((d) => d.severity === "error"));
    // 图版本未变（提案未落盘）。
    assert.equal(env.store.loadTopology("g")?.version, 1);
    assert.notEqual(env.store.loadTopology("g")?.name, "修好了");
  } finally {
    env.cleanup();
  }
});

// ─────────────────────────────────────────────────────────────
// 5. explainGraph
// ─────────────────────────────────────────────────────────────

test("P0：validate_ops/submit_proposal 暴露精确 GraphOp 判别 schema 与示例", async () => {
  const env = await makeEnv();
  try {
    const tools = buildCopilotTools({
      graphId: "g",
      store: env.store,
      prefabs: env.prefabs,
      sink: new InMemoryProposalSink(),
      nextProposalId: () => "p1",
    });
    const validate = tools.find((t) => t.name === "validate_ops")!;
    const submit = tools.find((t) => t.name === "submit_proposal")!;
    for (const tool of [validate, submit]) {
      assert.match(tool.description, /instantiate_prefab/);
      assert.match(tool.description, /add_edge/);
      assert.match(tool.description, /patch_node_overrides/);
      assert.match(tool.description, /极简合法示例/);
    }
    assert.ok(GRAPH_OP_SPEC.includes("禁止的伪造字段") || GRAPH_OP_SPEC.includes("禁止使用"));

    const validOps = [
      { op: "instantiate_prefab", uid: "src", prefabId: "builtin:source-task" },
      { op: "instantiate_prefab", uid: "eng", prefabId: "builtin:engineer" },
      {
        op: "add_edge",
        edge: { id: "e1", from: "src", to: "eng", kind: "required", enabled: true },
      },
      { op: "patch_node_overrides", uid: "eng", patch: { model: "gpt-5" } },
      { op: "set_node_exec_mode", uid: "eng", execMode: "bypass" },
    ];
    assert.equal(isValidGraphOps(validOps), true);
    // 伪造判别字段被拒
    assert.equal(isValidGraphOps([{ type: "add" }]), false);
    // 非法 kind / 缺 op 被拒
    assert.equal(
      isValidGraphOps([
        { op: "add_edge", edge: { id: "e", from: "a", to: "b", kind: "nope" } },
      ]),
      false,
    );
    assert.equal(isValidGraphOps([{ edge: {} }]), false);
  } finally {
    env.cleanup();
  }
});

test("P1-7：PiSessionRunner 无 model/modelRuntime 立即 COPILOT_MODEL_UNAVAILABLE，不挂死", async () => {
  const dir = mkdtempSync(join(tmpdir(), "calcite-copilot-guard-"));
  try {
    const runner = new PiSessionRunner({ cwd: dir });
    await assert.rejects(
      () => runner.createSession({ tools: [], systemPrompt: "x" }),
      (err: unknown) =>
        err instanceof CopilotModelUnavailableError && err.code === "COPILOT_MODEL_UNAVAILABLE",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("explainGraph：输出流转/热点/风险且不依赖 LLM", async () => {
  const env = await makeEnv();
  try {
    const service = new GraphCopilotService({
      store: env.store,
      prefabs: env.prefabs,
      runner: new ScriptedRunner([]),
      now: () => 1,
    });
    const text = service.explainGraph("g");
    assert.ok(text.includes("source=[src]"));
    assert.ok(text.includes("sink=[]"));
    assert.ok(text.includes("热点"));
    assert.ok(text.includes("风险"));
    assert.equal(service.explainGraph("missing"), "图 missing 不存在或尚未建图。");
  } finally {
    env.cleanup();
  }
});
