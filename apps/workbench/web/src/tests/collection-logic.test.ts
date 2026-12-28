import { test } from "node:test";
import assert from "node:assert/strict";
import type { MediaAttachment } from "../types.ts";
import {
  acceptsCollectionItem,
  appendAnnotationAttachment,
  collectionAcceptHint,
  collectionItemDragPayload,
  collectionKindForAttachments,
  collectionKindForProducerAttachments,
  collectionPreviewFamily,
  computeCollectionManifestHash,
  isDocumentLike,
  mergeCollectionItems,
  planAutoCollectionGate,
  planCollectionMergeEdges,
} from "../lib/collection-logic.ts";

function attachment(uri: string, kind: MediaAttachment["kind"], name?: string, mimeType = ""): MediaAttachment {
  return {
    id: uri,
    uri,
    kind,
    name: name ?? uri.split("/").pop() ?? uri,
    mimeType: mimeType || (kind === "image" ? "image/png" : ""),
  };
}

test("isDocumentLike：Word/PPT/PDF/文本/JSON 识别为文档预览体系", () => {
  for (const name of ["a.docx", "b.pptx", "c.pdf", "d.md", "e.txt", "f.csv", "g.json"]) {
    assert.equal(isDocumentLike(attachment(`mount://workspace/${name}`, "file", name)), true, name);
  }
  assert.equal(isDocumentLike(attachment("mount://workspace/a.png", "image", "a.png")), false);
  assert.equal(isDocumentLike(attachment("mount://workspace/a.mp4", "video", "a.mp4")), false);
});

test("特种篮 accept：相册拒文档、文档篮拒媒体、混合篮全收", () => {
  const image = attachment("mount://workspace/a.png", "image", "a.png");
  const doc = attachment("mount://workspace/a.docx", "file", "a.docx");
  assert.equal(acceptsCollectionItem("album", image), true);
  assert.equal(acceptsCollectionItem("album", doc), false);
  assert.equal(acceptsCollectionItem("document", doc), true);
  assert.equal(acceptsCollectionItem("document", image), false);
  assert.equal(acceptsCollectionItem("shelf", doc), true);
  assert.equal(acceptsCollectionItem("folder", image), true);
  assert.equal(acceptsCollectionItem("basket", image), true);
  assert.match(collectionAcceptHint("album"), /文档请拖到文档篮/);
});

test("mergeCollectionItems：去重、保序、按篮类型过滤并返回拒绝项", () => {
  const existing = [attachment("mount://workspace/a.png", "image", "a.png")];
  const incoming = [
    attachment("mount://workspace/a.png", "image", "a.png"),
    attachment("mount://workspace/b.png", "image", "b.png"),
    attachment("mount://workspace/c.docx", "file", "c.docx"),
  ];
  const album = mergeCollectionItems(existing, incoming, "album");
  assert.deepEqual(album.items.map((item) => item.uri), [
    "mount://workspace/a.png",
    "mount://workspace/b.png",
  ]);
  assert.equal(album.rejected.length, 1);
  assert.equal(album.rejected[0]?.uri, "mount://workspace/c.docx");

  const folder = mergeCollectionItems(existing, incoming, "folder");
  assert.deepEqual(folder.items.map((item) => item.uri), [
    "mount://workspace/a.png",
    "mount://workspace/b.png",
    "mount://workspace/c.docx",
  ]);
  assert.equal(folder.rejected.length, 0);
});

test("自动集合类型与预览体系统一", () => {
  const images = [attachment("mount://workspace/a.png", "image", "a.png")];
  const docs = [attachment("mount://workspace/a.docx", "file", "a.docx")];
  assert.equal(collectionKindForAttachments(images, "worker"), "album");
  assert.equal(collectionKindForAttachments(docs, "worker"), "document");
  assert.equal(collectionKindForProducerAttachments(images, "delivery"), "basket");
  assert.equal(collectionKindForProducerAttachments(docs, "delivery"), "basket");
  assert.equal(collectionKindForProducerAttachments(images, "worker"), "album");
  assert.equal(collectionKindForProducerAttachments(docs, "agent"), "document");
  const mixed = [images[0]!, docs[0]!];
  assert.equal(collectionKindForProducerAttachments(mixed, "resource"), "shelf");
  assert.equal(collectionKindForProducerAttachments(mixed, "agent"), "folder");
  assert.equal(collectionPreviewFamily("album"), "media");
  assert.equal(collectionPreviewFamily("document"), "document");
  assert.equal(collectionPreviewFamily("folder"), "mixed");
});

test("自动集合运行门：历史 completed 只做基线，运行中的 run 完成后可触发", () => {
  const fresh = { graphId: null, initialized: false, lastRunId: null };
  const historical = planAutoCollectionGate(fresh, "g1", "run-old", "completed");
  assert.equal(historical.action, "baseline");
  assert.deepEqual(historical.state, { graphId: "g1", initialized: true, lastRunId: "run-old" });

  const running = planAutoCollectionGate(fresh, "g1", "run-live", "running");
  assert.equal(running.action, "wait");
  assert.equal(running.state.lastRunId, null);
  const completed = planAutoCollectionGate(running.state, "g1", "run-live", "completed");
  assert.equal(completed.action, "process");
  assert.equal(completed.state.lastRunId, "run-live");
  const duplicate = planAutoCollectionGate(completed.state, "g1", "run-live", "completed");
  assert.equal(duplicate.action, "skip");

  const switched = planAutoCollectionGate(completed.state, "g2", "run-history", "completed");
  assert.equal(switched.action, "baseline", "切换图不能按历史 run 创建自动集合");
  assert.equal(switched.state.graphId, "g2");
});

test("目录同步指纹稳定；集合项可生成拖出载荷", () => {
  const items = [
    attachment("mount://workspace/b.png", "image", "b.png"),
    attachment("mount://workspace/a.png", "image", "a.png"),
  ];
  assert.equal(computeCollectionManifestHash(items), computeCollectionManifestHash([...items].reverse()));
  const payload = collectionItemDragPayload(items[0]!);
  assert.ok(payload);
  const parsed = JSON.parse(payload!);
  assert.equal(parsed.uri, "mount://workspace/b.png");
  assert.equal(parsed.alias, "workspace");
  assert.equal(parsed.kind, "image");
});

test("拖拽合并连线改接：等价边只删除源边，不重复添加", () => {
  const edges = [
    { id: "e_folder_basket", from: "folder", to: "basket", fromPort: "items", toPort: "in", kind: "required", enabled: true },
    { id: "e_shelf_basket", from: "shelf", to: "basket", fromPort: "items", toPort: "in", kind: "required", enabled: true },
    { id: "e_folder_worker", from: "folder", to: "worker", fromPort: "items", toPort: "in", kind: "required", enabled: true },
    { id: "e_producer_folder", from: "producer", to: "folder", fromPort: "required", toPort: "in", kind: "required", enabled: true },
  ] as const;
  const plan = planCollectionMergeEdges(edges, "folder", "shelf", "items", "in");
  assert.deepEqual(plan.deleteEdgeIds, ["e_folder_basket", "e_folder_worker", "e_producer_folder"]);
  assert.deepEqual(plan.addEdges.map((edge) => edge.id), [
    "merge_folder_e_folder_worker",
    "merge_folder_e_producer_folder",
  ]);
  assert.equal(plan.addEdges[0]?.from, "shelf");
  assert.equal(plan.addEdges[0]?.fromPort, "items");
  assert.equal(plan.addEdges[1]?.to, "shelf");
  assert.equal(plan.addEdges[1]?.toPort, "in");
});

test("拖拽合并：源/目标之间已有边时只删边，绝不生成自环", () => {
  const forward = [
    { id: "e_source_target", from: "source", to: "shelf", fromPort: "items", toPort: "in", kind: "required", enabled: true },
  ] as const;
  const forwardPlan = planCollectionMergeEdges(forward, "source", "shelf", "items", "in");
  assert.deepEqual(forwardPlan.deleteEdgeIds, ["e_source_target"]);
  assert.equal(forwardPlan.addEdges.length, 0);

  const reverse = [
    { id: "e_target_source", from: "shelf", to: "source", fromPort: "items", toPort: "in", kind: "required", enabled: true },
  ] as const;
  const reversePlan = planCollectionMergeEdges(reverse, "source", "shelf", "items", "in");
  assert.deepEqual(reversePlan.deleteEdgeIds, ["e_target_source"]);
  assert.equal(reversePlan.addEdges.length, 0);
});

test("标注保存保留原图，并去重替换旧标注", () => {
  const original = attachment("mount://workspace/original.png", "image", "original.png");
  const oldMark = attachment("mount://workspace/boards/annotated.png", "image", "annotated.png");
  const newMark = attachment("mount://workspace/boards/annotated.png", "image", "annotated-v2.png");
  assert.deepEqual(appendAnnotationAttachment([original, oldMark], newMark), [original, newMark]);
  assert.deepEqual(appendAnnotationAttachment([original], null), [original]);
});

test("判重：disabled 等价边不吞源边，conditionRoute/缺省端口参与 key", () => {
  const disabledEquivalent = [
    { id: "e_target_worker", from: "shelf", to: "worker", fromPort: "items", toPort: "in", kind: "required", enabled: false },
    { id: "e_source_worker", from: "source", to: "worker", fromPort: "items", toPort: "in", kind: "required", enabled: true },
  ] as const;
  const disabledPlan = planCollectionMergeEdges(disabledEquivalent, "source", "shelf", "items", "in");
  assert.deepEqual(disabledPlan.deleteEdgeIds, ["e_source_worker"]);
  assert.deepEqual(disabledPlan.addEdges.map((edge) => edge.id), ["merge_source_e_source_worker"]);

  const routes = [
    { id: "e_target_a", from: "shelf", to: "worker", fromPort: "items", toPort: "in", kind: "conditional", conditionRoute: "a", enabled: true },
    { id: "e_source_a", from: "source", to: "worker", fromPort: "items", toPort: "in", kind: "conditional", conditionRoute: "a", enabled: true },
    { id: "e_source_b", from: "source", to: "worker", fromPort: "items", toPort: "in", kind: "conditional", conditionRoute: "b", enabled: true },
  ] as const;
  const routePlan = planCollectionMergeEdges(routes, "source", "shelf", "items", "in");
  assert.deepEqual(routePlan.addEdges.map((edge) => edge.id), ["merge_source_e_source_b"]);
  assert.equal((routePlan.addEdges[0] as { conditionRoute?: string }).conditionRoute, "b");

  const defaultPorts = [
    { id: "e_target_worker", from: "shelf", to: "worker", toPort: "in", kind: "required", enabled: true },
    { id: "e_source_worker", from: "source", to: "worker", fromPort: "items", toPort: "in", kind: "required", enabled: true },
  ] as const;
  const defaultPortPlan = planCollectionMergeEdges(defaultPorts, "source", "shelf", "items", "in");
  assert.deepEqual(defaultPortPlan.addEdges, []);
});