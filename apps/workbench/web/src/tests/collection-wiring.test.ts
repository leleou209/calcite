/**
 * 集合特种篮的连线入口守卫：预览体系不匹配时在拖线阶段拒绝，
 * 不等到运行时清单才静默过滤。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { NodeConfig, NodeInstance, PortDef } from "../types.ts";
import { planWireConnection } from "../lib/port-wiring.ts";

function collectionTarget(kind: "album" | "document"): { node: NodeInstance; config: Partial<NodeConfig>; ports: PortDef[] } {
  const node: NodeInstance = {
    uid: `collection_${kind}`,
    primitive: "script",
    lifecycle: "active",
    execMode: "active",
    overrides: { collection: { kind, items: [] } },
  };
  const ports: PortDef[] = [
    { id: "in", label: "集合输入", dataType: "any", role: "optional", multiple: true, bundleMode: "collection" },
  ];
  return { node, config: { collection: { kind, items: [] }, ports: { inputs: ports } }, ports };
}

function plan(sourceType: "image" | "video" | "audio" | "document" | "text" | "json", kind: "album" | "document") {
  const target = collectionTarget(kind);
  return planWireConnection({
    sourceUid: "src",
    sourceLabel: "源",
    sourceType,
    targetNode: target.node,
    targetConfig: target.config,
    targetExistingInputs: target.ports,
    targetExistingIncomingEdges: [],
  });
}

test("相册：文档/文本/JSON 在连线入口被拒绝", () => {
  for (const sourceType of ["document", "text", "json"] as const) {
    const result = plan(sourceType, "album");
    assert.equal(result.ok, false, sourceType);
    assert.match(result.reason ?? "", /相册只接受图片\/视频\/音频/);
  }
});

test("文档篮：图片/视频/音频在连线入口被拒绝", () => {
  for (const sourceType of ["image", "video", "audio"] as const) {
    const result = plan(sourceType, "document");
    assert.equal(result.ok, false, sourceType);
    assert.match(result.reason ?? "", /文档篮只接受/);
  }
});

test("相册接受图片/视频/音频，文档篮接受文档/文本/JSON", () => {
  for (const sourceType of ["image", "video", "audio"] as const) {
    assert.equal(plan(sourceType, "album").ok, true, sourceType);
  }
  for (const sourceType of ["document", "text", "json"] as const) {
    assert.equal(plan(sourceType, "document").ok, true, sourceType);
  }
});