import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCatalog, groupCabinets, folderPaths, vaultReference } from "../components/vault-catalog.ts";
import type { VaultFileMetaView } from "../components/VaultWorkspacePage.tsx";

function file(folder: string, name: string) {
  return { folder, path: folder ? folder + "/" + name : name, name } as VaultFileMetaView;
}
const docs = [
  file("calcite/审查报告/后端分报告", "结论.md"),
  file("calcite/审查报告", "计划.md"),
  file("calcite/审查报告归档", "旧版.md"),
  file("", "首页.md"),
];
const cabinets = [
  { id: "r", folder: "calcite/审查报告", title: "审查", category: "审阅", graphId: "g1" },
  { id: "s", folder: "其他项目", title: "审查", category: "审阅", graphId: "g2" },
  { id: "u", folder: "通用", title: "公共", category: "规范" },
];

test("馆藏按路径段构树，补全父目录，文件与文件柜分开计数", () => {
  const catalog = buildCatalog({ files: docs, cabinets, folders: ["calcite/空目录"] });
  assert.equal(catalog.root.count, 4);
  assert.equal(catalog.paths.get("calcite")?.count, 3);
  const review = catalog.paths.get("calcite/审查报告")!;
  assert.equal(review.count, 2);
  assert.deepEqual(review.files, [docs[1]]);
  assert.equal(review.folders[0].name, "后端分报告");
  assert.equal(catalog.paths.get("calcite/空目录")?.count, 0);
  assert.deepEqual(catalog.unfiled, docs.slice(2));
  assert.deepEqual(catalog.empty, cabinets.slice(1));
  assert.deepEqual(folderPaths(docs[0].folder), ["", "calcite", "calcite/审查报告", "calcite/审查报告/后端分报告"]);
});

test("按图谱、类别交叉浏览，重名文件柜各自保留 ID", () => {
  assert.deepEqual(new Map(groupCabinets(cabinets, "graphId")).get("g2"), [cabinets[1]]);
  assert.deepEqual(new Map(groupCabinets(cabinets, "graphId")).get(""), [cabinets[2]]);
  assert.deepEqual(new Map(groupCabinets(cabinets, "category")).get("审阅"), cabinets.slice(0, 2));
});

test("兼容空库、无文件柜元数据与旧地址，复制固定版本引用时包含版本号", () => {
  assert.equal(buildCatalog(null).root.count, 0);
  assert.deepEqual(buildCatalog({ folders: [], files: docs }).unfiled, docs);
  const meta = { fileId: "file-1", path: "项目/计划.md", revision: 4 };
  assert.equal(vaultReference(meta, false), "fileId://file-1");
  assert.deepEqual(JSON.parse(vaultReference(meta, true)), { source: "vault", ref: "fileId://file-1", revision: 4 });
  assert.equal(vaultReference({ ...meta, fileId: undefined }, false), meta.path);
});
