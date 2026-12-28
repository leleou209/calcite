/**
 * Phase 2 QA 回归测试（4 项确认缺陷）：
 * 1. [P0] GraphEditor.opAddEdge 省略 enabled 时默认 true，通过 diagnoseGraphV2 / compileGraphV2；
 * 2. [P1] sink.exportAttachments 支持图本地导入素材 assets/<file> 与 mount:// URI，并与 Daemon 产物根对齐且守住安全围栏；
 * 3. [P2] archive.list_entries 在草稿图含无关未连线 builtin:inspector 节点时不触发 compileGraphV2 422（并支持室节点内部与缺失节点 404）；
 * 4. [P2] AssistantService.onToolEnd 将返回 `ERROR:` 文本的工具调用标记为 isError: true（含 toolCalls / parts / assistant_tool_end 事件）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  CompiledNodePlan,
  EdgeDefV2,
  ExecutorFactoryV2,
  GraphOp,
  GraphTopologyDef,
  MediaAttachment,
  NodeExecutorV2,
  NodeRequestV2,
  NodeResultV2,
} from "@calcite/contract";
import { ResourceNotFoundError } from "@calcite/contract";
import { SlotArchiveStore } from "@calcite/archive";
import { FileArtifactStore } from "@calcite/artifacts";
import {
  AssistantService,
  type CopilotSession,
  type CreateCopilotSessionDeps,
  type SessionRunner,
} from "@calcite/copilot";
import {
  compileGraphV2,
  createEmptyChamber,
  diagnoseGraphV2,
  GraphEditor,
  GraphPackageStore,
} from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import { MessageFlowRuntimeV2 } from "@calcite/runtime";
import { createCalciteDaemon } from "@calcite/daemon";

function mkTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeFixedSourceExecutor(attachments: MediaAttachment[]): ExecutorFactoryV2 {
  return {
    async create(node: CompiledNodePlan): Promise<NodeExecutorV2> {
      return {
        nodeUid: node.uid,
        async execute(_req: NodeRequestV2): Promise<NodeResultV2> {
          if (node.primitive === "source") {
            return { content: "# 交付文档正文", attachments };
          }
          return { content: "# 交付文档正文" };
        },
        async reset() {},
        async refresh() {},
        async dispose() {},
      };
    },
  };
}

// ─────────────────────────────────────────────────────────────
// 1. [P0] GraphEditor.opAddEdge 省略 enabled 默认 true
// ─────────────────────────────────────────────────────────────

test("[P0] GraphEditor.opAddEdge 省略 enabled 时默认 true，且通过 diagnoseGraphV2 / compileGraphV2", async () => {
  const ws = mkTempDir("calcite-qa-edge-");
  try {
    const store = new GraphPackageStore(ws);
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    const editor = new GraphEditor({ store, prefabs });

    const ops: GraphOp[] = [
      { op: "instantiate_prefab", prefabId: "builtin:source-task", uid: "src" },
      { op: "instantiate_prefab", prefabId: "builtin:inspector", uid: "judge" },
      { op: "instantiate_prefab", prefabId: "builtin:sink-artifact", uid: "out" },
      // 模拟 AI 提案省略 enabled 字段
      { op: "add_edge", edge: { id: "e_in", from: "src", to: "judge", kind: "required" } as EdgeDefV2 },
      { op: "add_edge", edge: { id: "e_out", from: "judge", to: "out", kind: "required" } as EdgeDefV2 },
      // 显式传 enabled: false 必须保留
      { op: "add_edge", edge: { id: "e_disabled", from: "src", to: "out", kind: "optional", enabled: false } },
    ];

    const res = await editor.apply("g-edge", {
      baseVersion: 0,
      idempotencyKey: "k-edge-1",
      ops,
    });
    assert.equal(res.ok, true, JSON.stringify(res));

    const loaded = store.loadTopology("g-edge");
    assert.ok(loaded);
    assert.equal(loaded.edges.e_in?.enabled, true, "省略 enabled 的边必须落盘为 enabled: true");
    assert.equal(loaded.edges.e_out?.enabled, true, "省略 enabled 的边必须落盘为 enabled: true");
    assert.equal(loaded.edges.e_disabled?.enabled, false, "显式 enabled: false 不得被覆盖");

    const diags = diagnoseGraphV2(loaded, prefabs, { mode: "compile" });
    const errors = diags.filter((d) => d.severity === "error");
    assert.deepEqual(errors, [], `不应出现 E08 等编译期错误：${JSON.stringify(errors)}`);

    const plan = compileGraphV2(loaded, prefabs);
    assert.ok(plan.edges.e_in, "compileGraphV2 必须包含 e_in");
    assert.ok(plan.edges.e_out, "compileGraphV2 必须包含 e_out");
    assert.equal(plan.edges.e_disabled?.enabled, false, "显式禁用的边必须保持 enabled: false");
    assert.deepEqual(plan.nodes.judge?.incoming, ["e_in"]);
    assert.deepEqual(plan.nodes.out?.incoming, ["e_out"], "显式禁用的边不得挂入目标节点 incoming");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ─────────────────────────────────────────────────────────────
// 2. [P1] sink.exportAttachments 解析 assets/<file>、mount:// 与对齐导出根
// ─────────────────────────────────────────────────────────────

test("[P1] sink.exportAttachments 导出图本地 assets/<file> 与 mount:// 附件，并拦截非法路径", async () => {
  const ws = mkTempDir("calcite-qa-sink-ws-");
  const extMount = mkTempDir("calcite-qa-sink-mount-");
  try {
    const graphId = "g-export";
    // 图本地导入素材（模拟 assets.import_local 落盘位置）
    const graphAssetsDir = join(ws, ".calcite", "graphs", graphId, "assets");
    mkdirSync(graphAssetsDir, { recursive: true });
    writeFileSync(join(graphAssetsDir, "abcdef012345-sample.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
    // 图内敏感文件（绝不允许通过 assets/.. 导出）
    writeFileSync(join(ws, ".calcite", "graphs", graphId, "graph.json"), `{"secret":true}`, "utf8");
    // 外部挂载素材
    mkdirSync(join(extMount, "refs"), { recursive: true });
    writeFileSync(join(extMount, "refs", "board.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 8, 7]));
    mkdirSync(join(extMount, ".git"), { recursive: true });
    writeFileSync(join(extMount, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");

    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    const archive = new SlotArchiveStore({ workspaceDir: ws });
    const artifactsDir = join(ws, ".calcite", "artifacts");
    const artifacts = new FileArtifactStore(artifactsDir);

    const attachments: MediaAttachment[] = [
      { id: "a-local", kind: "image", uri: "assets/abcdef012345-sample.png", mimeType: "image/png", name: "sample.png" },
      { id: "a-mount", kind: "image", uri: "mount://media/refs/board.png", mimeType: "image/png", name: "board.png" },
      { id: "a-evil-1", kind: "file", uri: "assets/../graph.json", mimeType: "application/json", name: "graph.json" },
      { id: "a-evil-2", kind: "file", uri: "mount://media/.git/HEAD", mimeType: "text/plain", name: "HEAD" },
    ];

    const topo: GraphTopologyDef = {
      schemaVersion: 2,
      id: graphId,
      name: graphId,
      profileTags: [],
      version: 1,
      maxLoopCount: 2,
      blackboard: {},
      nodes: {
        src: {
          uid: "src",
          prefabId: "builtin:source-task",
          primitive: "source",
          overrides: {
            source: {
              active: true,
              defaultContent: "# 交付文档正文",
              attachments,
            },
          },
          lifecycle: "active",
          execMode: "active",
        },
        out: {
          uid: "out",
          prefabId: "builtin:sink-artifact",
          primitive: "sink",
          overrides: {
            sink: {
              outputPath: "deliverables/final.md",
              writeFile: true,
              exportAttachments: true,
            },
          },
          lifecycle: "active",
          execMode: "active",
        },
      },
      edges: {
        e1: { id: "e1", from: "src", to: "out", kind: "required", enabled: true },
      },
    };

    const rt = new MessageFlowRuntimeV2({
      topology: topo,
      prefabs,
      archive,
      executors: makeFixedSourceExecutor(attachments),
      artifacts,
      artifactExportRootDir: artifactsDir,
      resolveMountUri: (uri) => {
        if (uri === "mount://media/refs/board.png") return join(extMount, "refs", "board.png");
        if (uri === "mount://media/.git/HEAD") return join(extMount, ".git", "HEAD");
        return undefined;
      },
    });

    const report = await rt.run({ graphId, branchId: "main", target: { mode: "full" } });
    assert.equal(report.status, "completed");

    // 交付文档与导出附件同处于 artifactsDir（.calcite/artifacts）下
    assert.equal(existsSync(join(artifactsDir, "deliverables", "final.md")), true);
    const exportedSample = join(artifactsDir, "deliverables", "assets", "sample.png");
    const exportedBoard = join(artifactsDir, "deliverables", "assets", "board.png");
    assert.equal(existsSync(exportedSample), true, "必须导出图本地 assets/<file>");
    assert.equal(existsSync(exportedBoard), true, "必须导出 mount:// 附件");
    assert.deepEqual(readFileSync(exportedSample), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
    assert.deepEqual(readFileSync(exportedBoard), Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 8, 7]));

    // 恶意穿越与 .git 路径必须拦截
    assert.equal(existsSync(join(artifactsDir, "deliverables", "assets", "graph.json")), false);
    assert.equal(existsSync(join(artifactsDir, "deliverables", "assets", "HEAD")), false);

    const writtenEvt = report.events.find((e) => e.type === "artifact_written");
    assert.ok(writtenEvt);
    assert.deepEqual(writtenEvt.data?.exportedAttachments, [
      "deliverables/assets/sample.png",
      "deliverables/assets/board.png",
    ]);
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(extMount, { recursive: true, force: true });
  }
});

test("[P1] Daemon 端到端接线：createCalciteDaemon 自动连通 resolveMountUri 与 artifactExportRootDir", async () => {
  const ws = mkTempDir("calcite-qa-daemon-sink-");
  const extMount = mkTempDir("calcite-qa-daemon-mount-");
  const srcAsset = join(extMount, "import-me.png");
  const mountAsset = join(extMount, "linked.png");
  writeFileSync(srcAsset, Buffer.from([1, 2, 3, 4]));
  writeFileSync(mountAsset, Buffer.from([5, 6, 7, 8]));

  let daemon: Awaited<ReturnType<typeof createCalciteDaemon>> | undefined;
  try {
    const attachmentsHolder: { list: MediaAttachment[] } = { list: [] };
    daemon = await createCalciteDaemon({
      workspaceDir: ws,
      port: 0,
      token: "qa-token",
      modelService: null,
      executorFactory: {
        async create(node: CompiledNodePlan): Promise<NodeExecutorV2> {
          return {
            nodeUid: node.uid,
            async execute(): Promise<NodeResultV2> {
              return node.primitive === "source"
                ? { content: "daemon sink body", attachments: attachmentsHolder.list }
                : { content: "daemon sink body" };
            },
            async reset() {},
            async refresh() {},
            async dispose() {},
          };
        },
      },
    });

    await daemon.router.dispatch({
      method: "workspace.create_graph",
      params: { graphId: "g-d", name: "Daemon Sink Test" },
    });
    await daemon.router.dispatch({
      method: "mounts.add",
      params: { alias: "ref", label: "Ref", path: extMount, kind: "media", access: "readonly" },
    });
    const importedRes = (await daemon.router.dispatch({
      method: "assets.import_local",
      params: { graphId: "g-d", sourcePath: srcAsset },
    })) as { result: MediaAttachment };
    assert.ok(importedRes.result.uri.startsWith("assets/"));

    attachmentsHolder.list = [
      importedRes.result,
      { id: "m1", kind: "image", uri: "mount://ref/linked.png", mimeType: "image/png", name: "linked.png" },
    ];

    const loaded = (await daemon.router.dispatch({
      method: "graph.load",
      params: { graphId: "g-d" },
    })) as { result: GraphTopologyDef };

    const applied = await daemon.router.dispatch({
      method: "graph.apply",
      params: {
        graphId: "g-d",
        baseVersion: loaded.result.version,
        idempotencyKey: "k-d-1",
        ops: [
          {
            op: "instantiate_prefab",
            prefabId: "builtin:source-task",
            uid: "src",
            overrides: {
              source: {
                active: true,
                defaultContent: "daemon sink body",
                attachments: attachmentsHolder.list,
              },
            },
          },
          {
            op: "instantiate_prefab",
            prefabId: "builtin:sink-artifact",
            uid: "out",
            overrides: {
              sink: { outputPath: "out/report.md", writeFile: true, exportAttachments: true },
            },
          },
          { op: "add_edge", edge: { id: "e1", from: "src", to: "out", kind: "required" } },
        ],
      },
    });
    assert.equal((applied as { result?: { ok?: boolean } }).result?.ok, true);

    const started = (await daemon.router.dispatch({
      method: "run.start",
      params: { graphId: "g-d" },
    })) as { result: { runId: string } };
    const runId = started.result.runId;
    for (let i = 0; i < 60; i++) {
      const view = await daemon.controller.view(runId);
      if (view && ["completed", "failed", "blocked", "cancelled"].includes(view.status)) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal((await daemon.controller.view(runId))?.status, "completed");

    const artifactsRoot = join(ws, ".calcite", "artifacts");
    assert.equal(existsSync(join(artifactsRoot, "out", "report.md")), true);
    assert.equal(existsSync(join(artifactsRoot, "out", "assets", "import-me.png")), true);
    assert.equal(existsSync(join(artifactsRoot, "out", "assets", "linked.png")), true);
  } finally {
    await daemon?.close("test");
    rmSync(ws, { recursive: true, force: true });
    rmSync(extMount, { recursive: true, force: true });
  }
});

// ─────────────────────────────────────────────────────────────
// 3. [P2] archive.list_entries 不因无关未连线 judge 报 422
// ─────────────────────────────────────────────────────────────

test("[P2] archive.list_entries 在草稿含无关未连线 builtin:inspector 时正常返回，且对室节点/缺失节点行为正确", async () => {
  const ws = mkTempDir("calcite-qa-archive-");
  let daemon: Awaited<ReturnType<typeof createCalciteDaemon>> | undefined;
  try {
    daemon = await createCalciteDaemon({
      workspaceDir: ws,
      port: 0,
      token: "qa-token",
      modelService: null,
      executorFactory: makeFixedSourceExecutor([]),
    });

    await daemon.router.dispatch({
      method: "workspace.create_graph",
      params: { graphId: "g-draft", name: "Draft With Unwired Judge" },
    });
    const loaded = (await daemon.router.dispatch({
      method: "graph.load",
      params: { graphId: "g-draft" },
    })) as { result: GraphTopologyDef };

    const chamberBundle = createEmptyChamber({ id: "ch1_inline", name: "室 1" });
    chamberBundle.inlineGraph.nodes.inner_worker = {
      uid: "inner_worker",
      prefabId: "builtin:engineer",
      primitive: "worker",
      overrides: { label: "室内节点" },
      lifecycle: "active",
      execMode: "active",
    };

    // 草稿中包含一个完全未连线的 builtin:inspector（compileGraphV2 会抛 E08_judge_no_input 422）
    const applyRes = await daemon.router.dispatch({
      method: "graph.apply",
      params: {
        graphId: "g-draft",
        baseVersion: loaded.result.version,
        idempotencyKey: "k-draft-1",
        ops: [
          { op: "instantiate_prefab", prefabId: "builtin:source-task", uid: "src" },
          { op: "instantiate_prefab", prefabId: "builtin:inspector", uid: "dangling_judge" },
          {
            op: "instantiate_prefab",
            prefabId: "builtin:chamber",
            uid: "ch1",
            overrides: {
              ports: chamberBundle.ports,
              subgraph: {
                mode: "chamber",
                graphId: "",
                inputMap: {},
                outputMap: {},
                inlineGraph: chamberBundle.inlineGraph,
                inlineLayout: chamberBundle.inlineLayout,
              },
            },
          },
        ],
      },
    });
    assert.equal((applyRes as { result?: { ok?: boolean } }).result?.ok, true, JSON.stringify(applyRes));

    // 查询无关节点 src：不应因 dangling_judge 未连线而报 422
    const srcEntries = daemon.controller.archiveListEntries("g-draft", "src");
    assert.deepEqual(srcEntries, []);

    // 查询室节点内部节点 inner_worker：应通过递归室节点查找成功返回
    const innerEntries = daemon.controller.archiveListEntries("g-draft", "inner_worker");
    assert.deepEqual(innerEntries, []);

    // 查询真正不存在的节点：仍必须抛 ResourceNotFoundError (404)
    assert.throws(
      () => daemon!.controller.archiveListEntries("g-draft", "no_such_node"),
      (err: unknown) => err instanceof ResourceNotFoundError,
    );
  } finally {
    await daemon?.close("test");
    rmSync(ws, { recursive: true, force: true });
  }
});

// ─────────────────────────────────────────────────────────────
// 4. [P2] AssistantService.onToolEnd 识别 ERROR: 文本结果为 isError: true
// ─────────────────────────────────────────────────────────────

test("[P2] AssistantService 将返回 ERROR: 文本的工具调用标记为 isError: true（toolCalls / parts / assistant_tool_end）", async () => {
  const ws = mkTempDir("calcite-qa-assistant-");
  try {
    const store = new GraphPackageStore(ws);
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();

    class ErrorTextToolRunner implements SessionRunner {
      async createSession(_deps: CreateCopilotSessionDeps): Promise<CopilotSession> {
        let listener: ((ev: unknown) => void) | undefined;
        return {
          async run() {
            listener?.({
              type: "tool_execution_start",
              toolCallId: "call-err",
              toolName: "inspect_node",
              args: { uid: "missing" },
            });
            listener?.({
              type: "tool_execution_end",
              toolCallId: "call-err",
              toolName: "inspect_node",
              result: { content: [{ type: "text", text: "ERROR: 节点不存在：missing" }], details: {} },
              isError: false,
              durationMs: 2,
            });
            listener?.({
              type: "tool_execution_start",
              toolCallId: "call-ok",
              toolName: "list_workspace_graphs",
              args: {},
            });
            listener?.({
              type: "tool_execution_end",
              toolCallId: "call-ok",
              toolName: "list_workspace_graphs",
              result: { content: [{ type: "text", text: "[]" }], details: {} },
              isError: false,
              durationMs: 1,
            });
          },
          getActiveToolNames: () => ["inspect_node", "list_workspace_graphs"],
          getLastAssistantText: () => "检查完成",
          subscribe(l: (ev: unknown) => void) {
            listener = l;
            return () => {
              listener = undefined;
            };
          },
          async dispose() {},
        };
      }
    }

    const svc = new AssistantService({
      workspaceDir: ws,
      store,
      prefabs,
      runner: new ErrorTextToolRunner(),
      inspect: {
        listRuns: () => [],
        runView: () => ({}),
        runTools: () => [],
        listEntries: () => [],
        readBlackboard: () => ({}),
        listConfiguredModels: () => [],
        listWorkspaceGraphs: () => [],
      },
    });

    const thread = svc.createThread("g");
    const events: Array<Record<string, unknown>> = [];
    const result = await svc.sendMessage("g", thread.threadId, "检查节点", {
      onEvent: (ev) => events.push(ev as Record<string, unknown>),
    });

    const toolCalls = result.message?.toolCalls ?? [];
    assert.equal(toolCalls.length, 2);
    const errCall = toolCalls.find((c) => c.id === "call-err");
    const okCall = toolCalls.find((c) => c.id === "call-ok");
    assert.equal(errCall?.isError, true, "ERROR: 文本结果的 toolCall 必须标记 isError: true");
    assert.equal(okCall?.isError, false, "正常工具调用仍应为 isError: false");

    const errPart = result.message?.parts?.find((p) => p.type === "tool" && p.callId === "call-err");
    assert.ok(errPart && errPart.type === "tool");
    assert.equal(errPart.isError, true, "message.parts 中对应工具块必须标记 isError: true");

    const errEvent = events.find((e) => e.type === "assistant_tool_end" && e.callId === "call-err");
    const okEvent = events.find((e) => e.type === "assistant_tool_end" && e.callId === "call-ok");
    assert.equal(errEvent?.isError, true, "assistant_tool_end 事件必须携带 isError: true");
    assert.equal(okEvent?.isError, false, "正常工具的 assistant_tool_end 事件应为 isError: false");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
