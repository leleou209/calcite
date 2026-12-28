import { test } from "node:test";
import assert from "node:assert/strict";
import type { NodeInstance, Topology } from "../types.ts";
import { buildFlowGraph, quickbarActionsForNode } from "../lib/flow-graph.ts";

const collectionNode: NodeInstance = {
  uid: "shelf",
  primitive: "script",
  lifecycle: "active",
  execMode: "active",
  overrides: {
    label: "资源栏",
    nodeClass: "collection",
    collection: {
      kind: "shelf",
      title: "资源栏",
      items: [
        {
          id: "img1",
          kind: "image",
          uri: "mount://workspace/outputs/a.png",
          mimeType: "image/png",
          name: "a.png",
        },
        {
          id: "doc1",
          kind: "text",
          uri: "mount://workspace/outputs/a.md",
          mimeType: "text/markdown",
          name: "a.md",
        },
      ],
    },
  },
};

const topology: Topology = {
  schemaVersion: 2,
  id: "g_collection",
  name: "collection",
  profileTags: [],
  version: 1,
  maxLoopCount: 5,
  blackboard: {},
  nodes: { shelf: collectionNode },
  edges: {},
};

test("集合节点：class/classCard/attachments 从 collection.items 合并", () => {
  const built = buildFlowGraph({
    topology,
    layout: { shelf: { x: 100, y: 100, w: 320, h: 240 } },
  });
  const node = built.nodes[0]!;
  assert.equal(node.data.nodeClass, "collection");
  assert.equal(node.data.classTag, "集合");
  assert.equal(node.data.classCard?.collectionKind, "shelf");
  assert.equal(node.data.classCard?.collectionCount, 2);
  assert.equal(node.data.classCard?.collectionPreviewFamily, "mixed");
  assert.deepEqual(node.data.attachments.map((item) => item.uri), [
    "mount://workspace/outputs/a.png",
    "mount://workspace/outputs/a.md",
  ]);
  assert.equal(node.width, 320);
  assert.equal(node.height, 240);
});

test("集合节点快捷栏只有集合与属性入口", () => {
  const actions = quickbarActionsForNode({
    primitive: "script",
    shape: "card",
    nodeClass: "collection",
  });
  assert.deepEqual(actions.map((action) => action.id), ["collection", "settings"]);
});