/**
 * Track W1：黑盒 QA 后端 P0 & P1 回归测试
 * - P0-1: graph.apply (draft/snapshot) 修改 update_graph_meta 同步刷新 WorkspaceCatalog（name/description/profileTags）
 * - P0-2 + P1-2: prefab.save 归档被引用单节点/室预制件时自动全工作区解绑（含嵌套室节点）并保留原 primitive，绝不 422 锁死图
 * - P1-3: workspace.create_graph 严格校验 graphId 字符集，422 明确中文提示
 * - P1-5: branch.fork 拦截空/纯空白分支名，无留档返回友好中文 422
 * - P1-7: mounts.mkdir 空/空白/非法字符返回精确中文错误（保留 MountError INVALID_ARGUMENT）
 * - P1-8: run.start 拒绝 0 活跃节点空画布（422），放行最小单节点图
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  CompiledNodePlan,
  ExecutorFactoryV2,
  GraphTopologyDef,
  NodeExecutorV2,
  NodePrefabDef,
  NodeResultV2,
  WorkspaceCatalogEntry,
} from "@calcite/contract";
import { createCalciteDaemon, MountError, MountRegistry } from "@calcite/daemon";

function mkTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeNoopExecutorFactory(): ExecutorFactoryV2 {
  return {
    async create(node: CompiledNodePlan): Promise<NodeExecutorV2> {
      return {
        nodeUid: node.uid,
        async execute(): Promise<NodeResultV2> {
          return { content: `ok:${node.uid}` };
        },
        async reset() {},
        async refresh() {},
        async dispose() {},
      };
    },
  };
}

function makeChamberInlineGraph(id: string, innerPrefabId: string): GraphTopologyDef {
  return {
    schemaVersion: 2,
    id,
    name: `Chamber ${id}`,
    profileTags: [],
    version: 1,
    maxLoopCount: 3,
    blackboard: {},
    nodes: {
      __chamber_in__: {
        uid: "__chamber_in__",
        primitive: "source",
        overrides: { label: "入口总排", toolMode: "none" },
        lifecycle: "active",
        execMode: "active",
      },
      inner_w: {
        uid: "inner_w",
        prefabId: innerPrefabId,
        primitive: "worker",
        overrides: { label: "内部定制节点" },
        lifecycle: "active",
        execMode: "active",
      },
      __chamber_out__: {
        uid: "__chamber_out__",
        primitive: "sink",
        overrides: { label: "出口总排", toolMode: "none" },
        lifecycle: "active",
        execMode: "active",
      },
    },
    edges: {
      e1: { id: "e1", from: "__chamber_in__", to: "inner_w", kind: "required", enabled: true },
      e2: { id: "e2", from: "inner_w", to: "__chamber_out__", kind: "required", enabled: true },
    },
  };
}

// ─────────────────────────────────────────────────────────────
// P0-1：草稿重命名必须同步更新 catalog.listGraphs()
// ─────────────────────────────────────────────────────────────

test("[P0-1] graph.apply draft 模式 update_graph_meta 同步刷新 WorkspaceCatalog 的 name/description/profileTags", async () => {
  const ws = mkTempDir("calcite-qa-p0-1-");
  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    token: "qa-tok",
    modelService: null,
    executorFactory: makeNoopExecutorFactory(),
  });
  try {
    const created = await daemon.router.dispatch({
      method: "workspace.create_graph",
      params: { graphId: "g-rename", name: "原始流程名", description: "初始描述" },
    });
    assert.equal("result" in created, true, JSON.stringify(created));

    const applied = await daemon.router.dispatch({
      method: "graph.apply",
      params: {
        graphId: "g-rename",
        baseVersion: 1,
        commitMode: "draft",
        idempotencyKey: "rename-draft-1",
        ops: [
          {
            op: "update_graph_meta",
            patch: {
              name: "重命名后的流程",
              description: "新的流程说明",
              profileTags: ["qa", "draft"],
            },
          },
        ],
      },
    });
    assert.equal("result" in applied, true, JSON.stringify(applied));
    const applyRes = (applied as { result: { ok: boolean; version: number } }).result;
    assert.equal(applyRes.version, 1, "draft 模式版本号不递增");

    const listed = await daemon.router.dispatch({
      method: "workspace.list_graphs",
      params: {},
    });
    assert.equal("result" in listed, true);
    const graphs = (listed as { result: WorkspaceCatalogEntry[] }).result;
    const entry = graphs.find((g) => g.graphId === "g-rename");
    assert.ok(entry, "catalog 中应存在 g-rename");
    assert.equal(entry.name, "重命名后的流程");
    assert.equal(entry.description, "新的流程说明");
    assert.deepEqual(entry.profileTags, ["qa", "draft"]);
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
  }
});

// ─────────────────────────────────────────────────────────────
// P0-2 + P1-2：归档被引用单节点预制件与室预制件（含嵌套室）自动解绑，不锁死图
// ─────────────────────────────────────────────────────────────

test("[P0-2 + P1-2] 归档被引用单节点预制件与室预制件（含嵌套室）自动展平解绑，保留原 primitive 且后续 graph.apply 200", async () => {
  const ws = mkTempDir("calcite-qa-p0-2-");
  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    token: "qa-tok",
    modelService: null,
    executorFactory: makeNoopExecutorFactory(),
  });
  try {
    await daemon.router.dispatch({
      method: "workspace.create_graph",
      params: { graphId: "g-prefab", name: "Prefab Archive Test" },
    });

    // 1) 创建单节点预制件 ws:custom-worker 与室预制件 ws:custom-chamber（其内部引用 ws:custom-worker）
    const savedWorker = await daemon.router.dispatch({
      method: "prefab.save",
      params: {
        prefab: {
          id: "ws:custom-worker",
          name: "定制执行者",
          description: "待归档的单节点预制件",
          category: "agent",
          icon: "bot",
          primitive: "worker",
          defaults: {
            label: "定制工位",
            persona: "你是严谨的评审员",
            toolMode: "readonly",
          },
        },
      },
    });
    assert.equal("result" in savedWorker, true, JSON.stringify(savedWorker));

    const savedChamber = await daemon.router.dispatch({
      method: "prefab.save",
      params: {
        prefab: {
          id: "ws:custom-chamber",
          name: "定制室预制件",
          description: "含内部预制件引用的室预制件",
          category: "control",
          icon: "box",
          primitive: "subgraph",
          assetKind: "chamber",
          defaults: {
            label: "审批室",
            subgraph: {
              mode: "chamber",
              targetGraphId: "",
              inputMap: {},
              outputMap: {},
              inlineGraph: makeChamberInlineGraph("ch_tpl_inner", "ws:custom-worker"),
            },
          },
        },
      },
    });
    assert.equal("result" in savedChamber, true, JSON.stringify(savedChamber));

    // 2) 在画布上实例化：
    //    - w_root: 直接引用 ws:custom-worker
    //    - ch_from_prefab: 直接引用 ws:custom-chamber（内部嵌套引用 ws:custom-worker）
    //    - ch_nested: 独立室节点，内部再嵌套一层室节点，最内层引用 ws:custom-worker
    const deepInnerGraph: GraphTopologyDef = {
      schemaVersion: 2,
      id: "ch_outer_graph",
      name: "Outer Chamber",
      profileTags: [],
      version: 1,
      maxLoopCount: 3,
      blackboard: {},
      nodes: {
        __chamber_in__: {
          uid: "__chamber_in__",
          primitive: "source",
          overrides: { label: "入口总排", toolMode: "none" },
          lifecycle: "active",
          execMode: "active",
        },
        sub_ch: {
          uid: "sub_ch",
          primitive: "subgraph",
          overrides: {
            label: "内层室",
            subgraph: {
              mode: "chamber",
              targetGraphId: "",
              inputMap: {},
              outputMap: {},
              inlineGraph: makeChamberInlineGraph("ch_deep_inner", "ws:custom-worker"),
            },
          },
          lifecycle: "active",
          execMode: "active",
        },
        __chamber_out__: {
          uid: "__chamber_out__",
          primitive: "sink",
          overrides: { label: "出口总排", toolMode: "none" },
          lifecycle: "active",
          execMode: "active",
        },
      },
      edges: {
        e1: { id: "e1", from: "__chamber_in__", to: "sub_ch", kind: "required", enabled: true },
        e2: { id: "e2", from: "sub_ch", to: "__chamber_out__", kind: "required", enabled: true },
      },
    };

    const addNodesRes = await daemon.router.dispatch({
      method: "graph.apply",
      params: {
        graphId: "g-prefab",
        baseVersion: 1,
        commitMode: "draft",
        idempotencyKey: "init-nodes-1",
        ops: [
          {
            op: "instantiate_prefab",
            prefabId: "ws:custom-worker",
            uid: "w_root",
            overrides: { label: "画布实例覆盖名" },
          },
          {
            op: "instantiate_prefab",
            prefabId: "ws:custom-chamber",
            uid: "ch_from_prefab",
          },
          {
            op: "add_custom_node",
            uid: "ch_nested",
            primitive: "subgraph",
            config: {
              label: "双层嵌套室",
              subgraph: {
                mode: "chamber",
                targetGraphId: "",
                inputMap: {},
                outputMap: {},
                inlineGraph: deepInnerGraph,
              },
            },
          },
        ],
      },
    });
    assert.equal("result" in addNodesRes, true, JSON.stringify(addNodesRes));

    // 监听 graph_version_bumped 事件，验证归档解绑时推送实时刷新广播
    const bumpedEvents: unknown[] = [];
    const unsubscribe = daemon.eventHub.subscribeGraph("g-prefab", (ev) => {
      if (ev.type === "graph_version_bumped") bumpedEvents.push(ev);
    });

    try {
      // 3) 归档 ws:custom-worker，并故意传入错误的 primitive:"source" 测试不会触发 prefab_primitive_mismatch
      const archivedWorker = await daemon.router.dispatch({
        method: "prefab.save",
        params: {
          prefab: {
            id: "ws:custom-worker",
            primitive: "source",
            archived: true,
          },
        },
      });
      assert.equal("result" in archivedWorker, true, JSON.stringify(archivedWorker));
      const archivedWorkerDef = (archivedWorker as { result: NodePrefabDef }).result;
      assert.equal(archivedWorkerDef.archived, true);
      assert.equal(archivedWorkerDef.primitive, "worker", "归档必须保留原 primitive");
      assert.ok(bumpedEvents.length >= 1, "解绑后必须广播 graph_version_bumped 事件");

      // 检查图内所有对 ws:custom-worker 的引用已完全展平
      const loaded1 = (
        (await daemon.router.dispatch({
          method: "graph.load",
          params: { graphId: "g-prefab" },
        })) as { result: GraphTopologyDef }
      ).result;

      const wRoot = loaded1.nodes.w_root;
      assert.ok(wRoot);
      assert.equal(wRoot.prefabId, undefined, "根节点 prefabId 应被清除");
      assert.equal(wRoot.syncedPrefabVersion, undefined);
      assert.equal(wRoot.overrides.label, "画布实例覆盖名", "实例 overrides 必须保留");
      assert.equal(wRoot.overrides.persona, "你是严谨的评审员", "原预制件 defaults 必须展平进 overrides");

      const chFromPrefabInner = loaded1.nodes.ch_from_prefab?.overrides.subgraph?.inlineGraph?.nodes.inner_w;
      assert.ok(chFromPrefabInner, "室预制件实例应被补丁写入解绑后的 inlineGraph");
      assert.equal(chFromPrefabInner.prefabId, undefined, "室预制件内部节点 prefabId 应被清除");
      assert.equal(chFromPrefabInner.overrides.persona, "你是严谨的评审员");

      const deepInnerNode =
        loaded1.nodes.ch_nested?.overrides.subgraph?.inlineGraph?.nodes.sub_ch?.overrides.subgraph?.inlineGraph?.nodes
          .inner_w;
      assert.ok(deepInnerNode, "多层嵌套室内部节点应存在");
      assert.equal(deepInnerNode.prefabId, undefined, "多层嵌套室内部节点 prefabId 应被清除");
      assert.equal(deepInnerNode.overrides.persona, "你是严谨的评审员");

      // 4) 再归档室预制件 ws:custom-chamber（同样故意传错误 primitive:"worker"）
      const prevBumps = bumpedEvents.length;
      const archivedChamber = await daemon.router.dispatch({
        method: "prefab.save",
        params: {
          prefab: {
            id: "ws:custom-chamber",
            primitive: "worker",
            archived: true,
          },
        },
      });
      assert.equal("result" in archivedChamber, true, JSON.stringify(archivedChamber));
      const archivedChamberDef = (archivedChamber as { result: NodePrefabDef }).result;
      assert.equal(archivedChamberDef.archived, true);
      assert.equal(archivedChamberDef.primitive, "subgraph", "归档室预制件必须保留 primitive: subgraph");
      assert.ok(bumpedEvents.length > prevBumps, "归档室预制件解绑后应再次广播 graph_version_bumped");

      const loaded2 = (
        (await daemon.router.dispatch({
          method: "graph.load",
          params: { graphId: "g-prefab" },
        })) as { result: GraphTopologyDef }
      ).result;
      const chNode = loaded2.nodes.ch_from_prefab;
      assert.ok(chNode);
      assert.equal(chNode.prefabId, undefined, "室节点 prefabId 应被清除");
      assert.equal(chNode.overrides.subgraph?.mode, "chamber");
      assert.ok(chNode.overrides.subgraph?.inlineGraph?.nodes.inner_w);

      // 5) 关键断言：归档后继续编辑整张图，必须成功返回 200（绝不出现 422 锁死）
      const editAfterArchive = await daemon.router.dispatch({
        method: "graph.apply",
        params: {
          graphId: "g-prefab",
          baseVersion: loaded2.version,
          commitMode: "draft",
          idempotencyKey: "edit-after-archive-1",
          ops: [
            {
              op: "patch_node_overrides",
              uid: "w_root",
              patch: { label: "归档后继续可编辑" },
            },
          ],
        },
      });
      assert.equal("result" in editAfterArchive, true, JSON.stringify(editAfterArchive));
    } finally {
      unsubscribe();
    }
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
  }
});

// ─────────────────────────────────────────────────────────────
// P1-3：createGraph 严格校验 graphId 字符集
// ─────────────────────────────────────────────────────────────

test("[P1-3] workspace.create_graph 拒绝非法字符 graphId 并返回 422 中文提示，放行合法标识", async () => {
  const ws = mkTempDir("calcite-qa-p1-3-");
  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    token: "qa-tok",
    modelService: null,
    executorFactory: makeNoopExecutorFactory(),
  });
  try {
    for (const badId of ["bad id!!", "中文流程", "-bad-prefix", "_bad_prefix", "bad.dot"]) {
      const res = await daemon.router.dispatch({
        method: "workspace.create_graph",
        params: { graphId: badId, name: "Bad" },
      });
      assert.equal("error" in res, true, `应拒绝 ${badId}`);
      const err = (res as { error: { httpStatus?: number; message: string } }).error;
      assert.equal(err.httpStatus, 422, `${badId} 应返回 422`);
      assert.equal(
        err.message,
        "流程标识仅支持字母、数字、短横线(-)和下划线(_)，且必须以字母或数字开头",
      );
    }

    for (const okId of ["g1", "multi-loop_1", "test_graph"]) {
      const res = await daemon.router.dispatch({
        method: "workspace.create_graph",
        params: { graphId: okId, name: `Graph ${okId}` },
      });
      assert.equal("result" in res, true, `${okId} 应成功创建: ${JSON.stringify(res)}`);
    }
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
  }
});

// ─────────────────────────────────────────────────────────────
// P1-5：branch.fork 空白分支名校验 + 无留档友好中文提示
// ─────────────────────────────────────────────────────────────

test("[P1-5] branch.fork 拦截空/空白分支名，且未运行节点分叉返回含「无留档」的友好中文 422", async () => {
  const ws = mkTempDir("calcite-qa-p1-5-");
  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    token: "qa-tok",
    modelService: null,
    executorFactory: makeNoopExecutorFactory(),
  });
  try {
    await daemon.router.dispatch({
      method: "workspace.create_graph",
      params: { graphId: "g-branch", name: "Branch Test" },
    });
    await daemon.router.dispatch({
      method: "graph.apply",
      params: {
        graphId: "g-branch",
        baseVersion: 1,
        commitMode: "draft",
        idempotencyKey: "br-node-1",
        ops: [{ op: "instantiate_prefab", prefabId: "builtin:source-task", uid: "src" }],
      },
    });

    for (const emptyName of ["", "   \t  "]) {
      const res = await daemon.router.dispatch({
        method: "branch.fork",
        params: { graphId: "g-branch", fromBranchId: "main", atNodeUid: "src", name: emptyName },
      });
      assert.equal("error" in res, true);
      const err = (res as { error: { message: string } }).error;
      assert.equal(err.message, "分支名称不能为空");
    }

    const noArchiveRes = await daemon.router.dispatch({
      method: "branch.fork",
      params: { graphId: "g-branch", fromBranchId: "main", atNodeUid: "src", name: "exp-1" },
    });
    assert.equal("error" in noArchiveRes, true);
    const err = (noArchiveRes as { error: { httpStatus?: number; message: string } }).error;
    assert.equal(err.httpStatus, 422);
    assert.ok(err.message.includes("无留档"), `错误信息应包含「无留档」，实际：${err.message}`);
    assert.ok(
      err.message.includes("请先运行一次流程"),
      `错误信息应给出友好操作指引，实际：${err.message}`,
    );
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
  }
});

// ─────────────────────────────────────────────────────────────
// P1-7：mounts.mkdir 精确中文校验（空白 / .. / 非法字符）
// ─────────────────────────────────────────────────────────────

test("[P1-7] MountRegistry.mkdir 拦截空白与非法字符并返回精确中文 MountError(INVALID_ARGUMENT)", () => {
  const ws = mkTempDir("calcite-qa-p1-7-");
  try {
    const mounts = new MountRegistry(ws);

    for (const emptyPath of ["", "   ", " /  / "]) {
      assert.throws(
        () => mounts.mkdir({ alias: "workspace", relativePath: emptyPath }),
        (err: unknown) => {
          assert.ok(err instanceof MountError);
          assert.equal(err.code, "INVALID_ARGUMENT");
          assert.equal(err.message, "文件夹名称不能为空");
          return true;
        },
      );
    }

    for (const badPath of ["..", "../escape", "sub/../escape", "a:b", "a*b", "a?b", 'a"b', "a<b", "a>b", "a|b"]) {
      assert.throws(
        () => mounts.mkdir({ alias: "workspace", relativePath: badPath }),
        (err: unknown) => {
          assert.ok(err instanceof MountError);
          assert.equal(err.code, "INVALID_ARGUMENT");
          assert.equal(err.message, '文件夹名称不能包含 .. 或 : * ? " < > | 等非法字符');
          return true;
        },
        `应拒绝非法路径 ${badPath}`,
      );
    }

    const ok = mounts.mkdir({ alias: "workspace", relativePath: "  docs/nested  " });
    assert.equal(ok.created, true);
    assert.equal(ok.relativePath, "docs/nested");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ─────────────────────────────────────────────────────────────
// P1-8：run.start 拒绝 0 活跃节点空画布，放行最小单节点图
// ─────────────────────────────────────────────────────────────

test("[P1-8] run.start 拒绝 0 活跃节点空画布（422），放行最小单节点图", async () => {
  const ws = mkTempDir("calcite-qa-p1-8-");
  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    token: "qa-tok",
    modelService: null,
    executorFactory: makeNoopExecutorFactory(),
  });
  try {
    await daemon.router.dispatch({
      method: "workspace.create_graph",
      params: { graphId: "g-empty", name: "Empty Canvas" },
    });

    const emptyStart = await daemon.router.dispatch({
      method: "run.start",
      params: { graphId: "g-empty", branchId: "main", goal: "测试空画布" },
    });
    assert.equal("error" in emptyStart, true, JSON.stringify(emptyStart));
    const emptyErr = (emptyStart as { error: { httpStatus?: number; message: string } }).error;
    assert.equal(emptyErr.httpStatus, 422);
    assert.equal(emptyErr.message, "当前画布还没有任何节点，请先添加步骤节点后再运行。");

    // 添加一个节点后再归档，0 活跃节点同样应被拦截
    await daemon.router.dispatch({
      method: "graph.apply",
      params: {
        graphId: "g-empty",
        baseVersion: 1,
        commitMode: "draft",
        idempotencyKey: "add-and-archive",
        ops: [
          { op: "instantiate_prefab", prefabId: "builtin:source-task", uid: "src" },
          { op: "archive_node", uid: "src", reason: "test" },
        ],
      },
    });
    const archivedOnlyStart = await daemon.router.dispatch({
      method: "run.start",
      params: { graphId: "g-empty", branchId: "main", goal: "测试全归档画布" },
    });
    assert.equal("error" in archivedOnlyStart, true);
    assert.equal(
      (archivedOnlyStart as { error: { httpStatus?: number } }).error.httpStatus,
      422,
    );

    // 恢复节点为 active 后，最小 1 节点图应可正常启动
    await daemon.router.dispatch({
      method: "graph.apply",
      params: {
        graphId: "g-empty",
        baseVersion: 1,
        commitMode: "draft",
        idempotencyKey: "restore-src",
        ops: [{ op: "restore_node", uid: "src" }],
      },
    });
    const okStart = await daemon.router.dispatch({
      method: "run.start",
      params: { graphId: "g-empty", branchId: "main", goal: "测试单节点画布" },
    });
    assert.equal("result" in okStart, true, JSON.stringify(okStart));
    assert.ok((okStart as { result: { runId: string } }).result.runId);
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
  }
});
