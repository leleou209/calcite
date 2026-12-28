/**
 * Track S1 后端核心修复与便携工作流导入导出测试：
 * 1. P0 Bug #1：线性图 script 失败透出真实脚本错误（非零退出码 / 缺 command / JS throw），绝不被吞成“缺少可用的 reject 边”；
 *    同时保留 script + reject 边回流循环、以及 judge 无 reject 边时的原有 missing_reject_edge 行为。
 * 2. P0 Bug #2：JS 沙箱注入 `input` 别名，兼容 `return input;` / `inputs.in` / `text` / `ctx`。
 * 3. 官方模板 `multi_loop_dev` / `parallel_review` / `assistant_to_delivery` 现代卡片尺寸零 AABB 重叠。
 * 4. `workspace.export_graph`（便携脱敏 + 随包 `ws:*` 预制件）→ `workspace.import_graph` 跨工作区往返导入与去重、剥离 `mountGrants`。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  CompiledNodePlan,
  EdgeDefV2,
  ExecutorFactoryV2,
  GraphTopologyDef,
  NodeExecutorV2,
  NodeInstanceDef,
  NodeRequestV2,
  NodeResultV2,
} from "@calcite/contract";
import { PrefabRegistry } from "@calcite/prefab";
import { SlotArchiveStore } from "@calcite/archive";
import { FileArtifactStore } from "@calcite/artifacts";
import { MessageFlowRuntimeV2 } from "@calcite/runtime";
import { ScriptNodeExecutor, dryRunScript } from "@calcite/node-agent";
import { RPC_V2_METHODS } from "@calcite/rpc";
import { buildTemplate } from "../../apps/daemon/src/templates.ts";
import { createCalciteDaemon } from "../../apps/daemon/src/index.ts";

const TOKEN = "s1-test-token";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeEdge(id: string, from: string, to: string, kind: EdgeDefV2["kind"] = "required"): EdgeDefV2 {
  return { id, from, to, kind, enabled: true };
}

function makeNode(
  uid: string,
  prefabId: string,
  primitive: NodeInstanceDef["primitive"],
  overrides: NodeInstanceDef["overrides"] = {},
): NodeInstanceDef {
  return {
    uid,
    prefabId,
    syncedPrefabVersion: 1,
    primitive,
    overrides,
    lifecycle: "active",
    execMode: "active",
  };
}

function makeLinearScriptTopology(id: string, scriptOverrides: NodeInstanceDef["overrides"]): GraphTopologyDef {
  return {
    schemaVersion: 2,
    id,
    name: id,
    profileTags: [],
    version: 1,
    maxLoopCount: 3,
    blackboard: {},
    nodes: {
      src: makeNode("src", "builtin:source-task", "source", {
        label: "任务输入",
        source: { defaultContent: "hello-input" },
      }),
      scr: makeNode("scr", "builtin:script-test", "script", {
        label: "脚本步骤",
        ...scriptOverrides,
      }),
      snk: makeNode("snk", "builtin:sink-artifact", "sink", {
        label: "交付产物",
        sink: { outputPath: "artifacts/out.md", format: "markdown" },
      }),
    },
    edges: {
      e1: makeEdge("e1", "src", "scr"),
      e2: makeEdge("e2", "scr", "snk"),
    },
  };
}

function createScriptFactory(
  extra?: (node: CompiledNodePlan, req: NodeRequestV2) => NodeResultV2 | Promise<NodeResultV2>,
): ExecutorFactoryV2 {
  return {
    async create(node, ctx): Promise<NodeExecutorV2> {
      if (node.primitive === "script") {
        return new ScriptNodeExecutor(node, { runId: ctx.runId, branchId: ctx.branchId });
      }
      return {
        nodeUid: node.uid,
        async execute(req) {
          if (extra) return extra(node, req);
          return { content: req.input || "ok" };
        },
        async reset() {},
        refresh() {},
        dispose() {},
      };
    },
  };
}

async function rpc(base: string, method: string, params: Record<string, unknown> = {}): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}/rpc`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${TOKEN}`,
      Connection: "close",
    },
    body: JSON.stringify({ id: 1, method, params }),
  });
  return { status: res.status, body: await res.json() };
}

// ═══════════════════════════════════════════════════════════
// 1. P0 Bug #1：线性图 script 失败透出真实脚本错误，绝不误报“缺少可用的 reject 边”
// ═══════════════════════════════════════════════════════════

test("P0 Bug #1：线性 source -> script -> sink 非零退出/缺 command/JS throw 均透出真实脚本错误，且脱敏密钥", async () => {
  const ws = makeTempDir("calcite-s1-bug1-");
  try {
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    const archive = new SlotArchiveStore({ workspaceDir: ws });
    const artifacts = new FileArtifactStore(ws);

    // 1a. 非零退出码 + stderr（含敏感 API Key）
    const secret = "sk-linear-secret-1234567890abcdef";
    const gExit = makeLinearScriptTopology("linear-exit-fail", {
      script: {
        runtime: "command",
        command: `node -e "process.stderr.write('REAL_STDERR_BOOM key=${secret}'); process.exit(2)"`,
        timeoutMs: 15_000,
      },
    });
    const rExit = await new MessageFlowRuntimeV2({
      topology: gExit,
      prefabs,
      archive,
      artifacts,
      executors: createScriptFactory(),
    }).run({ graphId: gExit.id, branchId: "main", target: { mode: "full" } });

    assert.equal(rExit.status, "failed");
    const exitFailEv = rExit.events.find((e) => e.type === "node_failed" && e.nodeId === "scr");
    assert.ok(exitFailEv, "应产生 script 节点的 node_failed 事件");
    const exitErr = String((exitFailEv.data as Record<string, unknown>)?.error ?? "");
    assert.match(exitErr, /SCRIPT_EXIT_NONZERO/);
    assert.match(exitErr, /REAL_STDERR_BOOM/);
    assert.ok(!exitErr.includes("缺少可用的 reject 边"), `绝不能被吞成缺少 reject 边：${exitErr}`);
    assert.ok(!exitErr.includes(secret), "报错中的密钥必须脱敏");

    // 1b. 缺少 command
    const gMissing = makeLinearScriptTopology("linear-missing-cmd", {
      script: {
        runtime: "command",
        command: "",
        timeoutMs: 15_000,
      },
    });
    const rMissing = await new MessageFlowRuntimeV2({
      topology: gMissing,
      prefabs,
      archive,
      artifacts,
      executors: createScriptFactory(),
    }).run({ graphId: gMissing.id, branchId: "main", target: { mode: "full" } });

    assert.equal(rMissing.status, "failed");
    const missingFailEv = rMissing.events.find((e) => e.type === "node_failed" && e.nodeId === "scr");
    assert.ok(missingFailEv);
    const missingErr = String((missingFailEv.data as Record<string, unknown>)?.error ?? "");
    assert.match(missingErr, /script_command_missing/);
    assert.ok(!missingErr.includes("缺少可用的 reject 边"));

    // 1c. 内联 JS 抛出异常
    const gThrow = makeLinearScriptTopology("linear-js-throw", {
      script: {
        runtime: "js",
        command: "",
        code: `throw new Error("JS_RUNTIME_BOOM_42");`,
        timeoutMs: 15_000,
      },
    });
    const rThrow = await new MessageFlowRuntimeV2({
      topology: gThrow,
      prefabs,
      archive,
      artifacts,
      executors: createScriptFactory(),
    }).run({ graphId: gThrow.id, branchId: "main", target: { mode: "full" } });

    assert.equal(rThrow.status, "failed");
    const throwFailEv = rThrow.events.find((e) => e.type === "node_failed" && e.nodeId === "scr");
    assert.ok(throwFailEv);
    const throwErr = String((throwFailEv.data as Record<string, unknown>)?.error ?? "");
    assert.match(throwErr, /JS_RUNTIME_BOOM_42/);
    assert.ok(!throwErr.includes("缺少可用的 reject 边"));
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("P0 Bug #1 回归保护：带 reject 边的 script-test 正常触发回流循环，judge 无 reject 边仍报 missing_reject_edge", async () => {
  const ws = makeTempDir("calcite-s1-bug1-compat-");
  try {
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    const archive = new SlotArchiveStore({ workspaceDir: ws });
    const artifacts = new FileArtifactStore(ws);

    // 1d. 带 reject 边的 script-test：第 1 轮非零退出回流，第 2 轮通过
    let workerAttempts = 0;
    const gLoop: GraphTopologyDef = {
      schemaVersion: 2,
      id: "script-reject-loop",
      name: "script-reject-loop",
      profileTags: [],
      version: 1,
      maxLoopCount: 3,
      blackboard: {},
      nodes: {
        src: makeNode("src", "builtin:source-task", "source", { source: { defaultContent: "start" } }),
        eng: makeNode("eng", "builtin:engineer", "worker", { label: "工程师" }),
        tst: makeNode("tst", "builtin:script-test", "script", {
          label: "单测脚本",
          script: {
            runtime: "command",
            command: `node -e "const ok = process.env.CALCITE_INPUT_TEXT.includes('PASS_NOW'); if (!ok) { process.stderr.write('test failed'); process.exit(1); } process.stdout.write('ALL_OK');"`,
            timeoutMs: 15_000,
          },
        }),
        snk: makeNode("snk", "builtin:sink-artifact", "sink", {
          sink: { outputPath: "artifacts/loop-out.md", format: "markdown" },
        }),
      },
      edges: {
        e1: makeEdge("e1", "src", "eng"),
        e2: makeEdge("e2", "eng", "tst"),
        e3: makeEdge("e3", "tst", "eng", "reject"),
        e4: makeEdge("e4", "tst", "snk"),
      },
    };
    const rLoop = await new MessageFlowRuntimeV2({
      topology: gLoop,
      prefabs,
      archive,
      artifacts,
      executors: createScriptFactory((node) => {
        if (node.uid === "eng") {
          workerAttempts += 1;
          return { content: workerAttempts === 1 ? "FIRST_BAD" : "PASS_NOW" };
        }
        return { content: "ok" };
      }),
    }).run({ graphId: gLoop.id, branchId: "main", target: { mode: "full" } });

    assert.equal(rLoop.status, "completed");
    assert.equal(workerAttempts, 2, "带 reject 边的 script-test 失败应回流重试一次");

    // 1e. judge 节点无 reject 边且返回 REJECT：保持原有 missing_reject_edge 语义
    const gJudge: GraphTopologyDef = {
      schemaVersion: 2,
      id: "judge-no-reject",
      name: "judge-no-reject",
      profileTags: [],
      version: 1,
      maxLoopCount: 3,
      blackboard: {},
      nodes: {
        src: makeNode("src", "builtin:source-task", "source", { source: { defaultContent: "check" } }),
        insp: makeNode("insp", "builtin:inspector", "judge", { label: "质检员" }),
        snk: makeNode("snk", "builtin:sink-artifact", "sink"),
      },
      edges: {
        e1: makeEdge("e1", "src", "insp"),
        e2: makeEdge("e2", "insp", "snk"),
      },
    };
    const rJudge = await new MessageFlowRuntimeV2({
      topology: gJudge,
      prefabs,
      archive,
      artifacts,
      executors: createScriptFactory((node) => {
        if (node.uid === "insp") return { content: "不达标", verdict: "REJECT", reason: "质量不通过" };
        return { content: "ok" };
      }),
    }).run({ graphId: gJudge.id, branchId: "main", target: { mode: "full" } });

    assert.equal(rJudge.status, "failed");
    const judgeFailEv = rJudge.events.find((e) => e.type === "node_failed" && e.nodeId === "insp");
    assert.ok(judgeFailEv);
    assert.equal((judgeFailEv.data as Record<string, unknown>)?.code, "missing_reject_edge");
    assert.match(String((judgeFailEv.data as Record<string, unknown>)?.error ?? ""), /缺少可用的 reject 边/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ═══════════════════════════════════════════════════════════
// 2. P0 Bug #2：JS 沙箱 `input` 别名 + `inputs` / `text` / `ctx` 全兼容
// ═══════════════════════════════════════════════════════════

test("P0 Bug #2：executeInlineJs / dryRunScript 同时支持 input、inputs.in、text 与 ctx", async () => {
  const ws = makeTempDir("calcite-s1-bug2-");
  try {
    // 无具名端口：input 回退为 text
    const rText = await dryRunScript({
      runtime: "js",
      code: "return `echo:${input}|text:${text}|cwd:${Boolean(ctx.cwd)}`;",
      sampleInputText: "hello-calcite",
      cwd: ws,
    });
    assert.equal(rText.ok, true, rText.error);
    assert.equal(rText.content, "echo:hello-calcite|text:hello-calcite|cwd:true");

    // 具名 `in` 端口：input 等于 inputs.in
    const rIn = await dryRunScript({
      runtime: "js",
      code: "return `${input}::${inputs.in}`;",
      sampleInputText: "fallback",
      samplePorts: { in: "from-in-port", other: "extra" },
      cwd: ws,
    });
    assert.equal(rIn.ok, true, rIn.error);
    assert.equal(rIn.content, "from-in-port::from-in-port");

    // 单一自定义端口：input 等于该唯一端口值
    const rSingle = await dryRunScript({
      runtime: "js",
      code: "return input.toUpperCase();",
      samplePorts: { topic: "quartz" },
      cwd: ws,
    });
    assert.equal(rSingle.ok, true, rSingle.error);
    assert.equal(rSingle.content, "QUARTZ");

    // 多端口（无 in/input/default）：input 等于 inputs 对象
    const rMulti = await dryRunScript({
      runtime: "js",
      code: "return `${input.a}+${input.b}`;",
      samplePorts: { a: "left", b: "right" },
      cwd: ws,
    });
    assert.equal(rMulti.ok, true, rMulti.error);
    assert.equal(rMulti.content, "left+right");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ═══════════════════════════════════════════════════════════
// 3. 官方模板坐标零 AABB 重叠（300×200 与 320×240 双重校验）
// ═══════════════════════════════════════════════════════════

function assertNoAabbOverlap(
  templateName: string,
  nodes: Record<string, { x: number; y: number; w?: number; h?: number }>,
  minW: number,
  minH: number,
): void {
  const entries = Object.entries(nodes);
  for (let i = 0; i < entries.length; i += 1) {
    const [idA, a] = entries[i]!;
    const aw = Math.max(a.w ?? 0, minW);
    const ah = Math.max(a.h ?? 0, minH);
    for (let j = i + 1; j < entries.length; j += 1) {
      const [idB, b] = entries[j]!;
      const bw = Math.max(b.w ?? 0, minW);
      const bh = Math.max(b.h ?? 0, minH);
      const overlapsX = a.x < b.x + bw && b.x < a.x + aw;
      const overlapsY = a.y < b.y + bh && b.y < a.y + ah;
      assert.equal(
        overlapsX && overlapsY,
        false,
        `${templateName} 节点 ${idA}(${a.x},${a.y},${aw}×${ah}) 与 ${idB}(${b.x},${b.y},${bw}×${bh}) 发生 AABB 重叠`,
      );
    }
  }
}

test("模板布局：multi_loop_dev / parallel_review / assistant_to_delivery 在 300×200 与 320×240 卡片尺寸下均零 AABB 重叠", () => {
  for (const tplName of ["multi_loop_dev", "parallel_review", "assistant_to_delivery"] as const) {
    const built = buildTemplate(tplName, `g-${tplName}`, tplName);
    assert.ok(built, `${tplName} 必须生成模板`);
    for (const [uid, box] of Object.entries(built.layout.nodes)) {
      assert.ok((box.w ?? 0) >= 290, `${tplName}.${uid} 宽度应适配现代卡片`);
      assert.ok((box.h ?? 0) >= 190, `${tplName}.${uid} 高度应适配现代卡片`);
    }
    assertNoAabbOverlap(tplName, built.layout.nodes, 300, 200);
    assertNoAabbOverlap(tplName, built.layout.nodes, 320, 240);
  }
});

// ═══════════════════════════════════════════════════════════
// 4. 便携 `.calcite.json` 导出与导入 RPC 往返测试
// ═══════════════════════════════════════════════════════════

test("workspace.export_graph（便携脱敏 + ws:* 预制件）→ workspace.import_graph 跨工作区往返与安全剥离", async () => {
  assert.ok(RPC_V2_METHODS.includes("workspace.import_graph"), "RPC_V2_METHODS 必须包含 workspace.import_graph");

  const wsSrc = makeTempDir("calcite-s1-exp-");
  const wsDst = makeTempDir("calcite-s1-imp-");
  const agentDir = makeTempDir("calcite-s1-agent-");
  const daemonSrc = await createCalciteDaemon({ workspaceDir: wsSrc, agentDir, port: 0, token: TOKEN });
  const daemonDst = await createCalciteDaemon({ workspaceDir: wsDst, agentDir, port: 0, token: TOKEN });
  const baseSrc = `http://127.0.0.1:${daemonSrc.address.port}`;
  const baseDst = `http://127.0.0.1:${daemonDst.address.port}`;

  try {
    const secretKey = "sk-portable-leak-test-9876543210";

    // 在源工作区创建自定义 ws:* 预制件（故意包含敏感密钥与 mountGrants）
    const savePf = await rpc(baseSrc, "prefab.save", {
      prefab: {
        id: "ws:custom-analyst",
        name: "自定义分析师",
        description: "用于便携包导出测试",
        category: "custom",
        icon: "sparkles",
        primitive: "worker",
        defaults: {
          label: "自定义分析师",
          persona: `分析数据，禁止泄露 ${secretKey}`,
          toolMode: "readonly",
          tools: ["read"],
          mountGrants: [{ alias: "ext_secret", mode: "rw" }],
        },
      },
    });
    assert.equal(savePf.status, 200, JSON.stringify(savePf.body));

    // 在源工作区创建图并引用 ws:custom-analyst，同时挂上 mountGrants、本地绝对路径与密钥
    const created = await rpc(baseSrc, "workspace.create_graph", {
      graphId: "portable-demo",
      name: "便携演示流程",
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));

    const applied = await rpc(baseSrc, "graph.apply", {
      graphId: "portable-demo",
      baseVersion: 1,
      idempotencyKey: "init-portable",
      ops: [
        { op: "instantiate_prefab", uid: "src", prefabId: "builtin:source-task" },
        { op: "instantiate_prefab", uid: "ana", prefabId: "ws:custom-analyst" },
        { op: "instantiate_prefab", uid: "scr", prefabId: "builtin:script-test" },
        { op: "instantiate_prefab", uid: "snk", prefabId: "builtin:sink-artifact" },
        {
          op: "patch_node_overrides",
          uid: "ana",
          patch: {
            persona: `携带密钥测试 ${secretKey}`,
            mountGrants: [{ alias: "local_docs", mode: "read" }],
          },
        },
        {
          op: "patch_node_overrides",
          uid: "scr",
          patch: {
            script: {
              runtime: "js",
              command: "",
              code: "return input;",
              cwd: "C:\\Users\\alice\\private-repo",
            },
          },
        },
        { op: "add_edge", edge: makeEdge("e1", "src", "ana") },
        { op: "add_edge", edge: makeEdge("e2", "ana", "scr") },
        { op: "add_edge", edge: makeEdge("e3", "scr", "snk") },
      ],
    });
    assert.equal(applied.status, 200, JSON.stringify(applied.body));

    const savedLayout = await rpc(baseSrc, "graph.save_layout", {
      graphId: "portable-demo",
      layout: {
        schemaVersion: 1,
        graphId: "portable-demo",
        nodes: {
          src: { x: 40, y: 200, w: 300, h: 200 },
          ana: { x: 440, y: 200, w: 300, h: 200 },
          scr: { x: 840, y: 200, w: 300, h: 200 },
          snk: { x: 1240, y: 200, w: 300, h: 200 },
        },
      },
    });
    assert.equal(savedLayout.status, 200, JSON.stringify(savedLayout.body));

    // A. 导出 portable=true 包：验证 bundleFormat、随包 ws:* 预制件、密钥脱敏、mountGrants 与绝对路径剥离
    const exportedPortable = await rpc(baseSrc, "workspace.export_graph", {
      graphId: "portable-demo",
      portable: true,
      includePrefabs: true,
      redactSecrets: true,
    });
    assert.equal(exportedPortable.status, 200, JSON.stringify(exportedPortable.body));
    const portableBundle = exportedPortable.body.result;
    assert.equal(portableBundle.bundleFormat, "calcite.portable.v1");
    assert.ok(Array.isArray(portableBundle.prefabs));
    assert.equal(portableBundle.prefabs.length, 1);
    assert.equal(portableBundle.prefabs[0].id, "ws:custom-analyst");
    const serializedPortable = JSON.stringify(portableBundle);
    assert.ok(!serializedPortable.includes(secretKey), "便携导出包绝不能泄露明文 API Key");
    assert.equal(portableBundle.graph.nodes.ana.overrides.mountGrants, undefined, "portable 模式必须剥离节点 mountGrants");
    assert.equal(portableBundle.graph.nodes.scr.overrides.script.cwd, undefined, "portable 模式必须剥离本机绝对路径 cwd");
    assert.equal(portableBundle.prefabs[0].defaults.mountGrants, undefined, "portable 模式必须剥离预制件 mountGrants");

    // B. 构造含不可信 mountGrants 的原始导出包，导入到全新目标工作区
    const exportedRaw = await rpc(baseSrc, "workspace.export_graph", {
      graphId: "portable-demo",
      portable: false,
      includePrefabs: true,
    });
    assert.equal(exportedRaw.status, 200);
    const rawBundle = exportedRaw.body.result;
    assert.ok(Array.isArray(rawBundle.graph.nodes.ana.overrides.mountGrants), "非 portable 导出保留原始 mountGrants 供本地备份");

    const imported1 = await rpc(baseDst, "workspace.import_graph", {
      bundle: rawBundle,
      name: "导入后的演示流程",
    });
    assert.equal(imported1.status, 200, JSON.stringify(imported1.body));
    const res1 = imported1.body.result;
    assert.equal(res1.graphId, "portable-demo");
    assert.equal(res1.name, "导入后的演示流程");
    assert.equal(res1.version, 1);
    assert.equal(res1.importedPrefabsCount, 1);
    assert.ok(
      (res1.warnings as string[]).some((w) => w.includes("mountGrants")),
      `导入含 mountGrants 的包时必须返回剥离告警：${JSON.stringify(res1.warnings)}`,
    );

    // 验证目标工作区已完整恢复图拓扑、布局与 ws:custom-analyst 预制件，且 mountGrants 已安全剥离
    const dstGraph = await rpc(baseDst, "graph.load", { graphId: res1.graphId });
    assert.equal(dstGraph.status, 200);
    assert.equal(Object.keys(dstGraph.body.result.nodes).length, 4);
    assert.equal(dstGraph.body.result.nodes.ana.overrides.mountGrants, undefined, "导入后节点 mountGrants 必须已被剥离");
    assert.equal(dstGraph.body.result.nodes.scr.overrides.script.cwd, undefined, "导入后本机绝对路径 cwd 必须已被清理");

    const dstLayout = await rpc(baseDst, "graph.load_layout", { graphId: res1.graphId });
    assert.equal(dstLayout.status, 200);
    assert.equal(dstLayout.body.result.nodes.ana.x, 440);
    assert.equal(dstLayout.body.result.nodes.snk.x, 1240);

    const dstPrefab = await rpc(baseDst, "prefab.get", { prefabId: "ws:custom-analyst" });
    assert.equal(dstPrefab.status, 200);
    assert.equal(dstPrefab.body.result.id, "ws:custom-analyst");
    assert.equal(dstPrefab.body.result.defaults.mountGrants, undefined);

    // C. 同名碰撞二次导入：自动生成 imported-<slug>-<4chars>，且不重复覆写已有自定义预制件
    const imported2 = await rpc(baseDst, "workspace.import_graph", {
      bundle: portableBundle,
    });
    assert.equal(imported2.status, 200, JSON.stringify(imported2.body));
    const res2 = imported2.body.result;
    assert.notEqual(res2.graphId, res1.graphId);
    assert.match(res2.graphId, /^imported-portable-demo-[0-9a-f]{4}$/);
    assert.equal(res2.importedPrefabsCount, 0, "已存在相同 ws:* 预制件时不得重复覆写");
  } finally {
    await daemonSrc.close("test");
    await daemonDst.close("test");
    rmSync(wsSrc, { recursive: true, force: true });
    rmSync(wsDst, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});
