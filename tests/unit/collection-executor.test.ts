import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  CompiledNodePlan,
  MediaAttachment,
  NodeRequestV2,
} from "../../packages/contract/src/v2-types.ts";
import { CollectionNodeExecutor } from "../../packages/node-agent/src/collection-executor.ts";

function attachment(uri: string, kind: MediaAttachment["kind"], name: string): MediaAttachment {
  return { id: uri, uri, kind, name, mimeType: kind === "image" ? "image/png" : "application/octet-stream" };
}

function node(
  kind: "shelf" | "folder" | "album" | "document" | "basket",
  items: MediaAttachment[] = [],
  outputPath?: string,
): CompiledNodePlan {
  const outPort = kind === "album" ? "images" : kind === "document" ? "docs" : "items";
  return {
    uid: `collection_${kind}`,
    primitive: "script",
    config: {
      nodeClass: "collection",
      label: kind,
      ports: {
        inputs: [
          { id: "in", label: "in", dataType: "any", role: "optional", multiple: true, bundleMode: "collection" },
        ],
        outputs: [
          { id: outPort, label: "out", dataType: "bundle", role: "artifact", multiple: true, bundleMode: "collection" },
        ],
      },
      collection: {
        kind,
        title: kind,
        items,
        ...(outputPath ? { outputPath, saveManifest: true } : {}),
      },
    },
  } as unknown as CompiledNodePlan;
}

function request(attachments: MediaAttachment[], cwd = "."): NodeRequestV2 {
  return {
    input: "",
    entry: 1,
    blackboardSlice: {},
    cwd,
    attachments,
  } as NodeRequestV2;
}

test("相册合并 items + 上游附件，按 URI 去重并拒绝文档", async () => {
  const image1 = attachment("mount://workspace/a.png", "image", "a.png");
  const image2 = attachment("mount://workspace/b.png", "image", "b.png");
  const doc = attachment("mount://workspace/c.docx", "file", "c.docx");
  const executor = new CollectionNodeExecutor(node("album", [image1]));
  const result = await executor.execute(request([image1, image2, doc]));
  assert.deepEqual(result.attachments?.map((item) => item.uri), [
    "mount://workspace/a.png",
    "mount://workspace/b.png",
  ]);
  assert.equal(result.bundleItems?.length, 2);
  assert.match(result.content, /已拒绝 1 项/);
  assert.ok(result.portOutputs?.images);
  assert.equal(result.portOutputs?.images?.attachments?.length, 2);
});

test("文档篮与混合文件夹按不同预览体系过滤", async () => {
  const image = attachment("mount://workspace/a.png", "image", "a.png");
  const doc = attachment("mount://workspace/a.docx", "file", "a.docx");
  const docExecutor = new CollectionNodeExecutor(node("document"));
  const docResult = await docExecutor.execute(request([image, doc]));
  assert.deepEqual(docResult.attachments?.map((item) => item.uri), ["mount://workspace/a.docx"]);
  assert.match(docResult.content, /已拒绝 1 项/);

  const folderExecutor = new CollectionNodeExecutor(node("folder"));
  const folderResult = await folderExecutor.execute(request([image, doc]));
  assert.deepEqual(folderResult.attachments?.map((item) => item.uri), [
    "mount://workspace/a.png",
    "mount://workspace/a.docx",
  ]);
});

test("产物篮保存 Markdown 清单到 outputPath", async () => {
  const dir = mkdtempSync(join(tmpdir(), "calcite-collection-"));
  try {
    const image = attachment("mount://workspace/a.png", "image", "a.png");
    const executor = new CollectionNodeExecutor(node("basket", [], "outputs/basket/manifest.md"));
    const result = await executor.execute(request([image], dir));
    assert.equal(result.attachments?.length, 1);
    assert.match(result.content, /清单已写入/);
    const saved = readFileSync(join(dir, "outputs", "basket", "manifest.md"), "utf8");
    assert.match(saved, /basket/);
    assert.match(saved, /a\.png/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("空集合也产出清晰清单，不伪造附件", async () => {
  const executor = new CollectionNodeExecutor(node("shelf"));
  const result = await executor.execute(request([]));
  assert.match(result.content, /空集合/);
  assert.equal(result.attachments, undefined);
  assert.equal(result.bundleItems, undefined);
});

test("产物篮 outputPath 支持 {{uid}}，多个篮不会互相覆盖", async () => {
  const dir = mkdtempSync(join(tmpdir(), "calcite-collection-uid-"));
  try {
    const image = attachment("mount://workspace/a.png", "image", "a.png");
    const planner = node("basket", [], "outputs/collection/{{uid}}/manifest.md");
    const first = new CollectionNodeExecutor(planner);
    const second = new CollectionNodeExecutor({ ...planner, uid: "basket_two" });
    await first.execute(request([image], dir));
    await second.execute(request([image], dir));
    const firstSaved = readFileSync(join(dir, "outputs", "collection", "collection_basket", "manifest.md"), "utf8");
    const secondSaved = readFileSync(join(dir, "outputs", "collection", "basket_two", "manifest.md"), "utf8");
    assert.match(firstSaved, /a\.png/);
    assert.match(secondSaved, /a\.png/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("运行时过滤 collection.items 里已有的不匹配项，不把文档混进相册", async () => {
  const image = attachment("mount://workspace/a.png", "image", "a.png");
  const doc = attachment("mount://workspace/a.docx", "file", "a.docx");
  const executor = new CollectionNodeExecutor(node("album", [doc, image]));
  const result = await executor.execute(request([]));
  assert.deepEqual(result.attachments?.map((item) => item.uri), ["mount://workspace/a.png"]);
  assert.match(result.content, /已拒绝 1 项/);
});

test("清单路径逃逸时返回明确落盘失败，不静默成功", async () => {
  const dir = mkdtempSync(join(tmpdir(), "calcite-collection-escape-"));
  try {
    const executor = new CollectionNodeExecutor(node("basket", [], "../escape/manifest.md"));
    const result = await executor.execute(request([], dir));
    assert.match(result.error ?? "", /collection_manifest_write_failed/);
    assert.doesNotMatch(result.content, /清单已写入/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});