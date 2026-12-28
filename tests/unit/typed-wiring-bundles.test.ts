/**
 * Stage 2 单元测试：
 * - defaultDeliveryForType（视频/文档/文件默认 on_demand；文本/图片/音频/json/bundle/any 默认 inline）
 * - inferOutputDataType（多模态源 / 画板 / plan_json / 显式端口优先级）
 * - checkPortCompatibility 强类型兼容性矩阵
 * - planWireConnection（普通节点同类 collection 合并 / 异构 packet 封包 / 特化演化 vs 室节点独立 Bus 引脚）
 * - planDisconnectCleanup（普通节点回收 vs 室节点内部连线保护晋升 declared）
 * - diagnoseGraphV2 W06_port_type_mismatch 非阻断警告
 * - MessageFlowRuntimeV2 按需清单（on_demand）与 collection / packet bundleItems 端到端透传留档
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  BundleItem,
  EdgeDefV2,
  GraphTopologyDef,
  MediaAttachment,
  NodeExecutorV2,
  NodeInstanceDef,
  NodeRequestV2,
  NodeResultV2,
  PortDef,
} from "@calcite/contract";
import { diagnoseGraphV2 } from "@calcite/graph";
import {
  checkPortCompatibility,
  defaultDeliveryForType,
  formatOnDemandManifest,
  inferOutputDataType,
  planDisconnectCleanup,
  planWireConnection,
} from "../../packages/graph/src/port-types.ts";
import { PrefabRegistry } from "@calcite/prefab";
import { SlotArchiveStore } from "@calcite/archive";
import { MessageFlowRuntimeV2 } from "@calcite/runtime";

function tmpDir(prefix = "calcite-stage2-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeNode(
  uid: string,
  primitive: NodeInstanceDef["primitive"] = "worker",
  extra: Partial<NodeInstanceDef> = {},
): NodeInstanceDef {
  return {
    uid,
    primitive,
    overrides: {},
    lifecycle: "active",
    execMode: "active",
    ...extra,
  };
}

// ═══════════════════════════════════════════════════════════
// 1. defaultDeliveryForType
// ═══════════════════════════════════════════════════════════

test("Stage2-1 defaultDeliveryForType：video/document/file 强制 on_demand，其余默认 inline", () => {
  assert.equal(defaultDeliveryForType("video"), "on_demand");
  assert.equal(defaultDeliveryForType("document"), "on_demand");
  assert.equal(defaultDeliveryForType("file"), "on_demand");

  assert.equal(defaultDeliveryForType("text"), "inline");
  assert.equal(defaultDeliveryForType("image"), "inline");
  assert.equal(defaultDeliveryForType("audio"), "inline");
  assert.equal(defaultDeliveryForType("json"), "inline");
  assert.equal(defaultDeliveryForType("bundle"), "inline");
  assert.equal(defaultDeliveryForType("any"), "inline");
});

// ═══════════════════════════════════════════════════════════
// 2. inferOutputDataType
// ═══════════════════════════════════════════════════════════

test("Stage2-2 inferOutputDataType：覆盖显式端口、各类附件、画板、files、plan_json、文本与兜底", () => {
  // 1) 显式端口优先
  const vidNode = makeNode("v1", "source");
  assert.equal(
    inferOutputDataType(
      vidNode,
      {
        ports: { outputs: [{ id: "video", label: "视频", dataType: "video" }] },
        source: { active: true, mode: "text" },
      },
      "video",
    ),
    "video",
  );

  // 2) source 附件种类推导（image / video / audio / text→document / file / 混合→bundle）
  const att = (kind: MediaAttachment["kind"], uri: string): MediaAttachment => ({
    id: uri,
    kind,
    uri,
    mimeType: "application/octet-stream",
  });
  assert.equal(
    inferOutputDataType(makeNode("s_img", "source"), {
      source: { mode: "media", attachments: [att("image", "a.png")] },
    }),
    "image",
  );
  assert.equal(
    inferOutputDataType(makeNode("s_vid", "source"), {
      source: { mode: "media", attachments: [att("video", "demo.mp4")] },
    }),
    "video",
  );
  assert.equal(
    inferOutputDataType(makeNode("s_aud", "source"), {
      source: { mode: "media", attachments: [att("audio", "voice.mp3")] },
    }),
    "audio",
  );
  assert.equal(
    inferOutputDataType(makeNode("s_doc", "source"), {
      source: { mode: "files", attachments: [att("text", "spec.md")] },
    }),
    "document",
  );
  assert.equal(
    inferOutputDataType(makeNode("s_file", "source"), {
      source: { mode: "files", attachments: [att("file", "data.bin")] },
    }),
    "file",
  );
  assert.equal(
    inferOutputDataType(makeNode("s_mix", "source"), {
      source: { mode: "media", attachments: [att("image", "a.png"), att("video", "b.mp4")] },
    }),
    "bundle",
  );

  // 3) Excalidraw 画板（references 或 label 含 .excalidraw）→ image
  assert.equal(
    inferOutputDataType(makeNode("b1", "source"), {
      references: ["boards/flow.excalidraw"],
    }),
    "image",
  );
  assert.equal(
    inferOutputDataType(makeNode("b2", "source"), {
      label: "系统架构.excalidraw",
    }),
    "image",
  );

  // 4) source.mode === "files" → document
  assert.equal(
    inferOutputDataType(makeNode("f1", "source"), {
      source: { active: true, mode: "files" },
    }),
    "document",
  );

  // 5) outputContract.mode === "plan_json" → json
  assert.equal(
    inferOutputDataType(makeNode("p1", "worker"), {
      outputContract: { mode: "plan_json", toolName: "submit_plan" },
    }),
    "json",
  );

  // 6) 文本 source / worker / judge → text
  assert.equal(
    inferOutputDataType(makeNode("t1", "source"), {
      source: { active: true, mode: "text" },
    }),
    "text",
  );
  assert.equal(inferOutputDataType(makeNode("w1", "worker"), {}), "text");
  assert.equal(inferOutputDataType(makeNode("j1", "judge"), {}), "text");

  // 7) script / gate 无显式非 any 输出口 → any
  assert.equal(inferOutputDataType(makeNode("sc1", "script"), {}), "any");
  assert.equal(inferOutputDataType(makeNode("g1", "gate"), {}), "any");
});

// ═══════════════════════════════════════════════════════════
// 3. checkPortCompatibility
// ═══════════════════════════════════════════════════════════

test("Stage2-3 checkPortCompatibility：精确匹配、软兼容与跨模态拒绝矩阵", () => {
  // Exact
  assert.equal(checkPortCompatibility("image", "image").level, "exact");
  assert.equal(checkPortCompatibility("video", "any").level, "exact");
  assert.equal(checkPortCompatibility("any", "image").level, "exact");
  assert.equal(checkPortCompatibility("video", "bundle").level, "exact");
  assert.equal(checkPortCompatibility("audio", "text", "packet").level, "exact");

  // Compatible
  assert.equal(checkPortCompatibility("document", "text").level, "compatible");
  assert.equal(checkPortCompatibility("text", "document").level, "compatible");
  assert.equal(checkPortCompatibility("image", "file").level, "compatible");
  assert.equal(checkPortCompatibility("video", "file").level, "compatible");
  assert.equal(checkPortCompatibility("audio", "file").level, "compatible");
  assert.equal(checkPortCompatibility("document", "file").level, "compatible");
  assert.equal(checkPortCompatibility("json", "file").level, "compatible");
  assert.equal(checkPortCompatibility("json", "text").level, "compatible");
  assert.equal(checkPortCompatibility("bundle", "text").level, "compatible");
  assert.equal(checkPortCompatibility("bundle", "any").level, "exact");

  // Incompatible
  for (const [src, dst] of [
    ["text", "image"],
    ["video", "image"],
    ["image", "video"],
    ["audio", "image"],
    ["text", "video"],
    ["text", "audio"],
  ] as const) {
    const res = checkPortCompatibility(src, dst);
    assert.equal(res.level, "incompatible", `${src} → ${dst} 应不兼容`);
    assert.ok(res.reason && res.reason.length > 0);
  }
});

// ═══════════════════════════════════════════════════════════
// 4. planWireConnection（普通节点 vs 室节点）
// ═══════════════════════════════════════════════════════════

test("Stage2-4 planWireConnection：普通节点声明吸附、默认口特化、同类 collection 合并与异构 packet 封包", () => {
  const worker = makeNode("w1", "worker");

  // (a) 显式指定不兼容目标端口 → 拒绝
  const badExplicit = planWireConnection({
    sourceUid: "src_txt",
    sourceLabel: "文本源",
    sourceType: "text",
    targetNode: worker,
    targetConfig: {
      ports: { inputs: [{ id: "ref_img", label: "参考图", dataType: "image", origin: "declared" }] },
    },
    targetExistingInputs: [{ id: "ref_img", label: "参考图", dataType: "image", origin: "declared" }],
    targetExistingIncomingEdges: [],
    explicitTargetPortId: "ref_img",
  });
  assert.equal(badExplicit.ok, false);
  assert.equal(badExplicit.compatibility?.level, "incompatible");

  // (b) 节点体落点：优先吸附空闲声明精确槽
  const declaredInputs: PortDef[] = [
    { id: "prompt", label: "指令", dataType: "text", origin: "declared" },
    { id: "ref_img", label: "参考图", dataType: "image", origin: "declared" },
  ];
  const snapDeclared = planWireConnection({
    sourceUid: "img1",
    sourceLabel: "首图",
    sourceType: "image",
    targetNode: worker,
    targetConfig: { ports: { inputs: declaredInputs } },
    targetExistingInputs: declaredInputs,
    targetExistingIncomingEdges: [],
  });
  assert.equal(snapDeclared.ok, true);
  assert.equal(snapDeclared.targetPortId, "ref_img");
  assert.equal(snapDeclared.action, "snap_existing");

  // (c) 同类（image / document / json）第二条线自动合并为 homogeneous collection
  const existingEdge1: EdgeDefV2 = {
    id: "e1",
    from: "img1",
    to: "w1",
    toPort: "ref_img",
    kind: "required",
    enabled: true,
  };
  const mergeImg = planWireConnection({
    sourceUid: "img2",
    sourceLabel: "次图",
    sourceType: "image",
    targetNode: worker,
    targetConfig: { ports: { inputs: declaredInputs } },
    targetExistingInputs: declaredInputs,
    targetExistingIncomingEdges: [existingEdge1],
  });
  assert.equal(mergeImg.ok, true);
  assert.equal(mergeImg.targetPortId, "ref_img");
  assert.equal(mergeImg.action, "promote_collection");
  assert.equal(mergeImg.targetPort?.multiple, true);
  assert.equal(mergeImg.targetPort?.bundleMode, "collection");

  // 文档同类合并同样支持 collection
  const docInputs: PortDef[] = [
    { id: "in_document_1", label: "文档A", dataType: "document", origin: "inferred", delivery: "on_demand" },
  ];
  const mergeDoc = planWireConnection({
    sourceUid: "doc2",
    sourceLabel: "文档B",
    sourceType: "document",
    targetNode: worker,
    targetConfig: { ports: { inputs: docInputs } },
    targetExistingInputs: docInputs,
    targetExistingIncomingEdges: [
      { id: "ed1", from: "doc1", to: "w1", toPort: "in_document_1", kind: "required", enabled: true },
    ],
  });
  assert.equal(mergeDoc.ok, true);
  assert.equal(mergeDoc.targetPortId, "in_document_1");
  assert.equal(mergeDoc.action, "promote_collection");
  assert.equal(mergeDoc.targetPort?.bundleMode, "collection");

  // JSON 同类合并同样支持 collection
  const jsonInputs: PortDef[] = [
    { id: "in_json_1", label: "计划A", dataType: "json", origin: "inferred", delivery: "inline" },
  ];
  const mergeJson = planWireConnection({
    sourceUid: "j2",
    sourceLabel: "计划B",
    sourceType: "json",
    targetNode: worker,
    targetConfig: { ports: { inputs: jsonInputs } },
    targetExistingInputs: jsonInputs,
    targetExistingIncomingEdges: [
      { id: "ej1", from: "j1", to: "w1", toPort: "in_json_1", kind: "required", enabled: true },
    ],
  });
  assert.equal(mergeJson.ok, true);
  assert.equal(mergeJson.action, "promote_collection");
  assert.equal(mergeJson.targetPort?.bundleMode, "collection");

  // (d) 仅有单个未使用默认 in (any) → 特化演化为 sourceType + 默认消费策略
  const defaultIn: PortDef[] = [{ id: "in", label: "主输入", dataType: "any", multiple: true }];
  const evolveVideo = planWireConnection({
    sourceUid: "vid1",
    sourceLabel: "宣传片",
    sourceType: "video",
    targetNode: worker,
    targetConfig: {},
    targetExistingInputs: defaultIn,
    targetExistingIncomingEdges: [],
  });
  assert.equal(evolveVideo.ok, true);
  assert.equal(evolveVideo.action, "specialize_default");
  assert.equal(evolveVideo.targetPortId, "in");
  assert.equal(evolveVideo.targetPort?.dataType, "video");
  assert.equal(evolveVideo.targetPort?.delivery, "on_demand");
  assert.equal(evolveVideo.targetPort?.origin, "inferred");

  // (e) 新增异模态演化端口
  const evolvedInputs = evolveVideo.nextInputs!;
  const addAudio = planWireConnection({
    sourceUid: "aud1",
    sourceLabel: "配音",
    sourceType: "audio",
    targetNode: worker,
    targetConfig: { ports: { inputs: evolvedInputs } },
    targetExistingInputs: evolvedInputs,
    targetExistingIncomingEdges: [
      { id: "ev1", from: "vid1", to: "w1", toPort: "in", kind: "required", enabled: true },
    ],
  });
  assert.equal(addAudio.ok, true);
  assert.equal(addAudio.action, "create_inferred");
  assert.equal(addAudio.targetPort?.id, "in_audio_1");
  assert.equal(addAudio.targetPort?.dataType, "audio");
  assert.equal(addAudio.targetPort?.delivery, "inline");
  assert.equal(addAudio.targetPort?.origin, "inferred");

  // (f) 异构封包（packAsPacket: true）创建并复用 bundle packet 口
  const createPacket = planWireConnection({
    sourceUid: "img1",
    sourceLabel: "封面图",
    sourceType: "image",
    targetNode: worker,
    targetConfig: { ports: { inputs: evolvedInputs } },
    targetExistingInputs: evolvedInputs,
    targetExistingIncomingEdges: [],
    packAsPacket: true,
  });
  assert.equal(createPacket.ok, true);
  assert.equal(createPacket.action, "create_packet");
  assert.equal(createPacket.targetPort?.dataType, "bundle");
  assert.equal(createPacket.targetPort?.bundleMode, "packet");
  assert.equal(createPacket.targetPort?.multiple, true);

  const appendPacket = planWireConnection({
    sourceUid: "doc1",
    sourceLabel: "脚本文档",
    sourceType: "document",
    targetNode: worker,
    targetConfig: { ports: { inputs: createPacket.nextInputs } },
    targetExistingInputs: createPacket.nextInputs!,
    targetExistingIncomingEdges: [
      { id: "ep1", from: "img1", to: "w1", toPort: createPacket.targetPortId!, kind: "required", enabled: true },
    ],
    packAsPacket: true,
  });
  assert.equal(appendPacket.ok, true);
  assert.equal(appendPacket.action, "append_packet");
  assert.equal(appendPacket.targetPortId, createPacket.targetPortId);
});

test("Stage2-5 planWireConnection：室节点（isChamber）始终派生独立 bus_only 引脚，不合并同类线", () => {
  const chamber = makeNode("ch1", "subgraph");

  // 1) 首根图片线 → 新建独立 bus_only 引脚
  const first = planWireConnection({
    sourceUid: "img1",
    sourceLabel: "主视觉",
    sourceType: "image",
    targetNode: chamber,
    targetConfig: { ports: { inputs: [] } },
    targetExistingInputs: [],
    targetExistingIncomingEdges: [],
    isChamber: true,
  });
  assert.equal(first.ok, true);
  assert.equal(first.action, "create_chamber_pin");
  assert.equal(first.targetPort?.delivery, "bus_only");
  assert.equal(first.targetPort?.origin, "inferred");
  assert.equal(first.targetPort?.dataType, "image");
  assert.equal(first.targetPortId, "in_image_1");

  // 2) 第二根同型图片线 → 仍派生独立 bus_only 引脚（绝不合并为 collection）
  const second = planWireConnection({
    sourceUid: "img2",
    sourceLabel: "辅视觉",
    sourceType: "image",
    targetNode: chamber,
    targetConfig: { ports: { inputs: first.nextInputs } },
    targetExistingInputs: first.nextInputs!,
    targetExistingIncomingEdges: [
      { id: "ec1", from: "img1", to: "ch1", toPort: "in_image_1", kind: "required", enabled: true },
    ],
    isChamber: true,
  });
  assert.equal(second.ok, true);
  assert.equal(second.action, "create_chamber_pin");
  assert.equal(second.targetPortId, "in_image_2");
  assert.equal(second.targetPort?.delivery, "bus_only");
  assert.equal(second.nextInputs?.length, 2);

  // 3) 室节点若显式开启 packAsPacket，则创建/追加 bundle bus_only 封包引脚
  const packed = planWireConnection({
    sourceUid: "doc1",
    sourceLabel: "材料包",
    sourceType: "document",
    targetNode: chamber,
    targetConfig: { ports: { inputs: second.nextInputs } },
    targetExistingInputs: second.nextInputs!,
    targetExistingIncomingEdges: [],
    isChamber: true,
    packAsPacket: true,
  });
  assert.equal(packed.ok, true);
  assert.equal(packed.action, "create_packet");
  assert.equal(packed.targetPort?.dataType, "bundle");
  assert.equal(packed.targetPort?.bundleMode, "packet");
  assert.equal(packed.targetPort?.delivery, "bus_only");
});

// ═══════════════════════════════════════════════════════════
// 5. planDisconnectCleanup
// ═══════════════════════════════════════════════════════════

test("Stage2-6 planDisconnectCleanup：普通节点仅回收无边 inferred 口；室节点保护内部引用并晋升 declared", () => {
  // 普通节点：declared 永不删除
  const keepDeclared = planDisconnectCleanup({
    targetConfig: {
      ports: {
        inputs: [{ id: "spec", label: "规格", dataType: "document", origin: "declared" }],
      },
    },
    disconnectedPortId: "spec",
    remainingEdgesOnPort: 0,
  });
  assert.equal(keepDeclared.shouldRemovePort, false);

  // 普通节点：inferred 仍有剩余入边不删除
  const keepBusy = planDisconnectCleanup({
    targetConfig: {
      ports: {
        inputs: [{ id: "in_image_1", label: "图集", dataType: "image", origin: "inferred", multiple: true }],
      },
    },
    disconnectedPortId: "in_image_1",
    remainingEdgesOnPort: 1,
  });
  assert.equal(keepBusy.shouldRemovePort, false);

  // 普通节点：inferred 且无剩余边 → 回收；若清空则恢复 clean unset (undefined)
  const removeSole = planDisconnectCleanup({
    targetConfig: {
      ports: {
        inputs: [{ id: "in", label: "视频", dataType: "video", origin: "inferred", delivery: "on_demand" }],
      },
    },
    disconnectedPortId: "in",
    remainingEdgesOnPort: 0,
  });
  assert.equal(removeSole.shouldRemovePort, true);
  assert.equal(removeSole.nextInputs, undefined);

  // 普通节点：有多个口时仅删被断开的 inferred 口
  const removeOne = planDisconnectCleanup({
    targetConfig: {
      ports: {
        inputs: [
          { id: "in", label: "主输入", dataType: "text", origin: "declared" },
          { id: "in_video_1", label: "视频", dataType: "video", origin: "inferred" },
        ],
      },
    },
    disconnectedPortId: "in_video_1",
    remainingEdgesOnPort: 0,
  });
  assert.equal(removeOne.shouldRemovePort, true);
  assert.equal(removeOne.nextInputs?.length, 1);
  assert.equal(removeOne.nextInputs?.[0]?.id, "in");

  // 室节点：内部仍有连线引用（chamberInternalUsageCount > 0）→ 严禁删除，晋升为 declared！
  const protectChamberPin = planDisconnectCleanup({
    targetConfig: {
      ports: {
        inputs: [
          { id: "in_image_1", label: "主视觉", dataType: "image", origin: "inferred", delivery: "bus_only" },
        ],
      },
    },
    disconnectedPortId: "in_image_1",
    remainingEdgesOnPort: 0,
    isChamber: true,
    chamberInternalUsageCount: 2,
  });
  assert.equal(protectChamberPin.shouldRemovePort, false);
  assert.equal(protectChamberPin.promotedToDeclared, true);
  assert.equal(protectChamberPin.nextInputs?.[0]?.origin, "declared");

  // 室节点：内部无引用且外部无剩余边 → 安全回收
  const removeChamberPin = planDisconnectCleanup({
    targetConfig: {
      ports: {
        inputs: [
          { id: "in_image_1", label: "主视觉", dataType: "image", origin: "inferred", delivery: "bus_only" },
        ],
      },
    },
    disconnectedPortId: "in_image_1",
    remainingEdgesOnPort: 0,
    isChamber: true,
    chamberInternalUsageCount: 0,
  });
  assert.equal(removeChamberPin.shouldRemovePort, true);
  assert.deepEqual(removeChamberPin.nextInputs, []);
});

// ═══════════════════════════════════════════════════════════
// 6. diagnoseGraphV2 W06_port_type_mismatch
// ═══════════════════════════════════════════════════════════

test("Stage2-7 diagnoseGraphV2：显式端口跨模态不兼容报非阻断 warning W06_port_type_mismatch", () => {
  const ws = tmpDir("calcite-diag-w06-");
  try {
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();

    const topology: GraphTopologyDef = {
      schemaVersion: 2,
      id: "g_port_mismatch",
      name: "端口类型不兼容诊断",
      profileTags: [],
      version: 1,
      maxLoopCount: 3,
      blackboard: {},
      nodes: {
        vid: {
          uid: "vid",
          prefabId: "builtin:source-video",
          primitive: "source",
          overrides: {},
          lifecycle: "active",
          execMode: "active",
        },
        eng: {
          uid: "eng",
          prefabId: "builtin:engineer",
          primitive: "worker",
          overrides: {
            ports: {
              inputs: [
                { id: "ref_img", label: "参考图", dataType: "image", origin: "declared" },
                { id: "pkg", label: "封包", dataType: "bundle", bundleMode: "packet", multiple: true },
              ],
            },
          },
          lifecycle: "active",
          execMode: "active",
        },
        snk: {
          uid: "snk",
          prefabId: "builtin:sink-preview",
          primitive: "sink",
          overrides: {},
          lifecycle: "active",
          execMode: "active",
        },
      },
      edges: {
        e_bad: {
          id: "e_bad",
          from: "vid",
          to: "eng",
          fromPort: "video",
          toPort: "ref_img",
          kind: "required",
          enabled: true,
        },
        e_ok_packet: {
          id: "e_ok_packet",
          from: "vid",
          to: "eng",
          fromPort: "video",
          toPort: "pkg",
          kind: "required",
          enabled: true,
        },
        e_out: {
          id: "e_out",
          from: "eng",
          to: "snk",
          kind: "required",
          enabled: true,
        },
      },
    };

    const diags = diagnoseGraphV2(topology, prefabs);
    const errors = diags.filter((d) => d.severity === "error");
    assert.deepEqual(errors, [], "W06_port_type_mismatch 必须是非阻断 warning");
    const mismatches = diags.filter((d) => d.code === "W06_port_type_mismatch");
    assert.equal(mismatches.length, 1);
    assert.equal(mismatches[0]?.edgeId, "e_bad");
    assert.equal(mismatches[0]?.severity, "warning");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ═══════════════════════════════════════════════════════════
// 7. Runtime：on_demand 轻量清单 + collection & packet bundleItems 端到端交付
// ═══════════════════════════════════════════════════════════

test("Stage2-8 Runtime on_demand 清单：大文档与视频不膨胀主提示词，portInputs 保留完整元数据", async () => {
  const ws = tmpDir("calcite-rt-ondemand-");
  try {
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    const archive = new SlotArchiveStore({ workspaceDir: ws });

    const hugeDoc = Array.from({ length: 120 }, (_, i) => `第${i + 1}行：详细系统规范正文内容 ABCDEFGHIJ`).join("\n");
    assert.ok(hugeDoc.length > 3000);

    const videoAtt: MediaAttachment = {
      id: "att_v1",
      kind: "video",
      uri: "mount://media/demo-walkthrough.mp4",
      mimeType: "video/mp4",
      name: "demo-walkthrough.mp4",
    };

    const topology: GraphTopologyDef = {
      schemaVersion: 2,
      id: "g_ondemand",
      name: "按需清单测试",
      profileTags: [],
      version: 1,
      maxLoopCount: 2,
      blackboard: {},
      nodes: {
        prompt_src: {
          uid: "prompt_src",
          prefabId: "builtin:source-text",
          primitive: "source",
          overrides: {
            label: "任务指令",
            source: { active: true, mode: "text", defaultContent: "请先阅读大纲再按需查阅文档与视频。" },
          },
          lifecycle: "active",
          execMode: "active",
        },
        doc_src: {
          uid: "doc_src",
          prefabId: "builtin:source-document",
          primitive: "source",
          overrides: {
            label: "完整规范文档",
            source: {
              active: true,
              mode: "files",
              defaultContent: hugeDoc,
              attachments: [
                {
                  id: "att_d1",
                  kind: "text",
                  uri: "docs/spec-full.md",
                  mimeType: "text/markdown",
                  name: "spec-full.md",
                },
              ],
            },
            ports: { outputs: [{ id: "doc", label: "文档", dataType: "document" }] },
          },
          lifecycle: "active",
          execMode: "active",
        },
        vid_src: {
          uid: "vid_src",
          prefabId: "builtin:source-video",
          primitive: "source",
          overrides: {
            label: "演示录屏",
            source: {
              active: true,
              mode: "media",
              defaultContent: "视频字幕元数据占位",
              attachments: [videoAtt],
            },
          },
          lifecycle: "active",
          execMode: "active",
        },
        worker: {
          uid: "worker",
          prefabId: "builtin:engineer",
          primitive: "worker",
          overrides: {
            label: "分析工位",
            ports: {
              inputs: [
                { id: "prompt", label: "指令", dataType: "text", delivery: "inline" },
                { id: "spec_doc", label: "规范文档", dataType: "document", delivery: "on_demand" },
                { id: "demo_vid", label: "演示视频", dataType: "video", delivery: "on_demand" },
              ],
            },
          },
          lifecycle: "active",
          execMode: "active",
        },
        snk: {
          uid: "snk",
          prefabId: "builtin:sink-preview",
          primitive: "sink",
          overrides: { label: "结果" },
          lifecycle: "active",
          execMode: "active",
        },
      },
      edges: {
        e1: { id: "e1", from: "prompt_src", to: "worker", toPort: "prompt", kind: "required", enabled: true },
        e2: { id: "e2", from: "doc_src", to: "worker", fromPort: "doc", toPort: "spec_doc", kind: "required", enabled: true },
        e3: { id: "e3", from: "vid_src", to: "worker", fromPort: "video", toPort: "demo_vid", kind: "required", enabled: true },
        e4: { id: "e4", from: "worker", to: "snk", kind: "required", enabled: true },
      },
    };

    let capturedReq: NodeRequestV2 | undefined;
    const runtime = new MessageFlowRuntimeV2({
      topology,
      prefabs,
      archive,
      executors: {
        create: async (node): Promise<NodeExecutorV2> => ({
          nodeUid: node.uid,
          execute: async (req: NodeRequestV2): Promise<NodeResultV2> => {
            capturedReq = req;
            return { content: "OK" };
          },
          reset: async () => undefined,
          refresh: () => undefined,
          dispose: () => undefined,
        }),
      },
    });

    const report = await runtime.run({
      graphId: topology.id,
      branchId: "main",
      target: { mode: "full" },
    });
    assert.equal(report.status, "completed");
    assert.ok(capturedReq, "worker 必须收到请求");

    // Inline 内容正常出现，但 3000+ 字符大文档正文绝不膨胀进 req.input
    assert.match(capturedReq!.input, /请先阅读大纲再按需查阅文档与视频/);
    assert.match(capturedReq!.input, /\[按需输入清单 · 未内联正文，需查看时请按路径\/引用读取\]/);
    assert.match(capturedReq!.input, /docs\/spec-full\.md/);
    assert.match(capturedReq!.input, /mount:\/\/media\/demo-walkthrough\.mp4/);
    assert.ok(
      !capturedReq!.input.includes("第120行："),
      "on_demand 大文档正文尾部不得被内联进 req.input",
    );
    assert.ok(capturedReq!.input.length < 1000, `req.input 应保持轻量，实际 ${capturedReq!.input.length}`);

    // portInputs 保留完整正文、附件、dataType 与 delivery
    const docPortIn = capturedReq!.portInputs?.spec_doc?.[0];
    assert.ok(docPortIn);
    assert.equal(docPortIn!.content, hugeDoc);
    assert.equal(docPortIn!.dataType, "document");
    assert.equal(docPortIn!.delivery, "on_demand");

    const vidPortIn = capturedReq!.portInputs?.demo_vid?.[0];
    assert.ok(vidPortIn);
    assert.equal(vidPortIn!.dataType, "video");
    assert.equal(vidPortIn!.delivery, "on_demand");
    assert.equal(vidPortIn!.attachments?.[0]?.uri, videoAtt.uri);

    // 独立验证 formatOnDemandManifest 预览截断至 120 字符
    const manifest = formatOnDemandManifest([
      {
        portLabel: "长文",
        fromNodeUid: "doc_src",
        dataType: "document",
        content: "X".repeat(500),
      },
    ]);
    assert.match(manifest, /500 字符 \/ 1 行/);
    assert.ok(!manifest.includes("X".repeat(125)));
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("Stage2-9 Runtime Collection & Packet：多路同类集合与异构封包 bundleItems 端到端透传并留档", async () => {
  const ws = tmpDir("calcite-rt-bundles-");
  try {
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    const archive = new SlotArchiveStore({ workspaceDir: ws });

    const img1Att: MediaAttachment = { id: "i1", kind: "image", uri: "assets/hero.png", mimeType: "image/png" };
    const img2Att: MediaAttachment = { id: "i2", kind: "image", uri: "assets/detail.png", mimeType: "image/png" };
    const docAtt: MediaAttachment = { id: "d1", kind: "text", uri: "docs/brief.md", mimeType: "text/markdown" };

    const topology: GraphTopologyDef = {
      schemaVersion: 2,
      id: "g_bundles",
      name: "Collection 与 Packet 透传测试",
      profileTags: [],
      version: 1,
      maxLoopCount: 2,
      blackboard: {},
      nodes: {
        img_a: {
          uid: "img_a",
          prefabId: "builtin:source-media",
          primitive: "source",
          overrides: {
            label: "首图素材",
            source: { active: true, mode: "media", defaultContent: "图A说明", attachments: [img1Att] },
          },
          lifecycle: "active",
          execMode: "active",
        },
        img_b: {
          uid: "img_b",
          prefabId: "builtin:source-media",
          primitive: "source",
          overrides: {
            label: "次图素材",
            source: { active: true, mode: "media", defaultContent: "图B说明", attachments: [img2Att] },
          },
          lifecycle: "active",
          execMode: "active",
        },
        doc_c: {
          uid: "doc_c",
          prefabId: "builtin:source-document",
          primitive: "source",
          overrides: {
            label: "简报文档",
            source: { active: true, mode: "files", defaultContent: "# 产品简报", attachments: [docAtt] },
            ports: { outputs: [{ id: "doc", label: "文档", dataType: "document" }] },
          },
          lifecycle: "active",
          execMode: "active",
        },
        // 同类集合节点：将 img_a + img_b 合并为 image collection，并向下游 packet 透传
        collector: {
          uid: "collector",
          prefabId: "builtin:engineer",
          primitive: "worker",
          overrides: {
            label: "图集整理器",
            ports: {
              inputs: [
                {
                  id: "gallery",
                  label: "图集",
                  dataType: "image",
                  multiple: true,
                  bundleMode: "collection",
                  delivery: "inline",
                },
              ],
              outputs: [
                {
                  id: "packed_gallery",
                  label: "图集输出",
                  dataType: "image",
                  bundleMode: "collection",
                },
              ],
            },
          },
          lifecycle: "active",
          execMode: "active",
        },
        // 异构封包节点：同时接图集 collection + 文档 doc_c，打包成 packet 透传给下游 consumer
        packer: {
          uid: "packer",
          prefabId: "builtin:engineer",
          primitive: "worker",
          overrides: {
            label: "异构封包器",
            ports: {
              inputs: [
                {
                  id: "in_packet",
                  label: "异构封包",
                  dataType: "bundle",
                  multiple: true,
                  bundleMode: "packet",
                  delivery: "inline",
                },
              ],
              outputs: [{ id: "out_packet", label: "封包出口", dataType: "bundle", bundleMode: "packet" }],
            },
          },
          lifecycle: "active",
          execMode: "active",
        },
        consumer: {
          uid: "consumer",
          prefabId: "builtin:engineer",
          primitive: "worker",
          overrides: {
            label: "封包消费工位",
            ports: {
              inputs: [{ id: "pkg", label: "接收封包", dataType: "bundle", bundleMode: "packet" }],
            },
          },
          lifecycle: "active",
          execMode: "active",
        },
        snk: {
          uid: "snk",
          prefabId: "builtin:sink-preview",
          primitive: "sink",
          overrides: { label: "最终交付" },
          lifecycle: "active",
          execMode: "active",
        },
      },
      edges: {
        e1: { id: "e1", from: "img_a", to: "collector", toPort: "gallery", kind: "required", enabled: true },
        e2: { id: "e2", from: "img_b", to: "collector", toPort: "gallery", kind: "required", enabled: true },
        e3: { id: "e3", from: "collector", to: "packer", fromPort: "packed_gallery", toPort: "in_packet", kind: "required", enabled: true },
        e4: { id: "e4", from: "doc_c", to: "packer", fromPort: "doc", toPort: "in_packet", kind: "required", enabled: true },
        e5: { id: "e5", from: "packer", to: "consumer", fromPort: "out_packet", toPort: "pkg", kind: "required", enabled: true },
        e6: { id: "e6", from: "consumer", to: "snk", kind: "required", enabled: true },
      },
    };

    const seenReqs = new Map<string, NodeRequestV2>();
    const runtime = new MessageFlowRuntimeV2({
      topology,
      prefabs,
      archive,
      executors: {
        create: async (node): Promise<NodeExecutorV2> => ({
          nodeUid: node.uid,
          execute: async (req: NodeRequestV2): Promise<NodeResultV2> => {
            seenReqs.set(node.uid, req);
            if (node.uid === "collector") {
              const items: BundleItem[] = req.bundleItems ?? [];
              return {
                content: `collected:${items.length}`,
                bundleItems: items,
                portOutputs: {
                  packed_gallery: {
                    content: `gallery:${items.length}`,
                    dataType: "image",
                    bundleItems: items,
                  },
                },
              };
            }
            if (node.uid === "packer") {
              const items: BundleItem[] = req.bundleItems ?? [];
              return {
                content: `packed:${items.length}`,
                bundleItems: items,
                portOutputs: {
                  out_packet: {
                    content: `packet:${items.length}`,
                    dataType: "bundle",
                    bundleItems: items,
                  },
                },
              };
            }
            const finalItems = req.bundleItems ?? [];
            return {
              content: finalItems.map((it) => `${it.dataType}:${it.label}`).join("|"),
            };
          },
          reset: async () => undefined,
          refresh: () => undefined,
          dispose: () => undefined,
        }),
      },
    });

    const report = await runtime.run({
      graphId: topology.id,
      branchId: "main",
      target: { mode: "full" },
    });
    assert.equal(report.status, "completed");

    // 1) collector 收到 2 张图片组成的同类 collection
    const collectorReq = seenReqs.get("collector")!;
    assert.equal(collectorReq.bundleItems?.length, 2);
    assert.deepEqual(
      collectorReq.bundleItems?.map((it) => ({
        dataType: it.dataType,
        fromNodeUid: it.fromNodeUid,
        uri: it.attachments?.[0]?.uri,
      })),
      [
        { dataType: "image", fromNodeUid: "img_a", uri: "assets/hero.png" },
        { dataType: "image", fromNodeUid: "img_b", uri: "assets/detail.png" },
      ],
    );

    // 2) packer 收到异构封包：2 张图片 + 1 份文档，各自保留 dataType 与 delivery
    const packerReq = seenReqs.get("packer")!;
    assert.equal(packerReq.bundleItems?.length, 3);
    const docBundleItem = packerReq.bundleItems?.find((it) => it.fromNodeUid === "doc_c");
    assert.ok(docBundleItem);
    assert.equal(docBundleItem!.dataType, "document");
    assert.equal(docBundleItem!.delivery, "on_demand");
    assert.equal(docBundleItem!.attachments?.[0]?.uri, "docs/brief.md");

    // 3) consumer 经由 portOutputs.out_packet.bundleItems 完整收到全部 3 条封包项
    const consumerReq = seenReqs.get("consumer")!;
    assert.equal(consumerReq.bundleItems?.length, 3);
    assert.equal(consumerReq.portInputs?.pkg?.[0]?.bundleItems?.length, 3);
    assert.equal(report.outputs.snk, "image:首图素材|image:次图素材|document:简报文档");

    // 4) 留档 SlotEntryRecord 完整记录了 SlotInputPayload / SlotOutputPayload 的 dataType 与 bundleItems
    const packerEntry = archive.getEntry(topology.id, "main", "packer", 1);
    assert.ok(packerEntry);
    assert.equal(packerEntry!.inputsByEdge.e3?.bundleItems?.length, 2);
    assert.equal(packerEntry!.inputsByEdge.e4?.dataType, "document");
    assert.equal(packerEntry!.output.bundleItems?.length, 3);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
