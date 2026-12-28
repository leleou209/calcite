import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SlotArchiveStore } from "@calcite/archive";
import type {
  ExecutorFactoryV2,
  GraphTopologyDef,
  NodeRequestV2,
} from "@calcite/contract";
import { PrefabRegistry } from "@calcite/prefab";
import { MessageFlowRuntimeV2 } from "@calcite/runtime";

test("Node v2 param:<key> 槽位连线实时注入 bindPath、{{key}} 模板插值且不污染正文主输入", async () => {
  const dir = mkdtempSync(join(tmpdir(), "calcite-param-socket-"));
  try {
    const prefabs = new PrefabRegistry({ workspaceDir: dir });
    prefabs.loadAll();
    const archive = new SlotArchiveStore({ workspaceDir: dir });
    const topology: GraphTopologyDef = {
      schemaVersion: 2,
      id: "g-param-socket",
      name: "参数槽位注入测试",
      profileTags: [],
      version: 1,
      maxLoopCount: 2,
      blackboard: {},
      nodes: {
        src_main: {
          uid: "src_main",
          primitive: "source",
          overrides: { label: "主内容", source: { mode: "text", defaultContent: "请润色这段技术方案" } },
          lifecycle: "active",
          execMode: "active",
        },
        src_style: {
          uid: "src_style",
          primitive: "source",
          overrides: { label: "风格参数源", source: { mode: "text", defaultContent: "学术严谨风" } },
          lifecycle: "active",
          execMode: "active",
        },
        src_count: {
          uid: "src_count",
          primitive: "source",
          overrides: { label: "数量参数源", source: { mode: "text", defaultContent: "4" } },
          lifecycle: "active",
          execMode: "active",
        },
        worker_1: {
          uid: "worker_1",
          prefabId: "builtin:engineer",
          primitive: "worker",
          overrides: {
            label: "受控执行节点",
            persona: "请以{{style}}写作，输出{{count}}条要点。",
            socketizedParams: ["style", "count"],
            exposedControls: [
              { key: "style", label: "文风", type: "text", defaultValue: "口语风", socketable: true },
              {
                key: "count",
                label: "输出数量",
                type: "number",
                defaultValue: 1,
                min: 1,
                max: 8,
                bindPath: "mediaGen.count",
                socketable: true,
              },
            ],
            mediaGen: { kind: "image", prompt: "style={{style}}", count: 1 },
          },
          lifecycle: "active",
          execMode: "active",
        },
      },
      edges: {
        e_main: { id: "e_main", from: "src_main", to: "worker_1", toPort: "in", kind: "required", enabled: true },
        e_style: { id: "e_style", from: "src_style", to: "worker_1", toPort: "param:style", kind: "required", enabled: true },
        e_count: { id: "e_count", from: "src_count", to: "worker_1", toPort: "param:count", kind: "required", enabled: true },
      },
    };

    let capturedReq: NodeRequestV2 | undefined;
    const executors: ExecutorFactoryV2 = {
      async create(node) {
        return {
          nodeUid: node.uid,
          async execute(req) {
            capturedReq = req;
            return { content: `ok:${req.node.config.persona}` };
          },
          async reset() {},
          refresh() {},
          dispose() {},
        };
      },
    };

    const rt = new MessageFlowRuntimeV2({
      topology,
      prefabs,
      archive,
      executors,
    });

    const report = await rt.run({
      graphId: topology.id,
      branchId: "main",
      target: { mode: "full" },
    });
    assert.equal(report.status, "completed");
    assert.ok(capturedReq, "worker_1 必须被执行");
    assert.equal(capturedReq.input, "请润色这段技术方案", "param:* 入边不得混入正文主输入");
    assert.equal(capturedReq.node.config.persona, "请以学术严谨风写作，输出4条要点。");
    assert.equal(capturedReq.node.config.mediaGen?.count, 4, "数字型 param:count 必须自动强转并写入 bindPath");
    assert.equal(capturedReq.node.config.paramValues?.style, "学术严谨风");
    assert.equal(capturedReq.node.config.paramValues?.count, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
