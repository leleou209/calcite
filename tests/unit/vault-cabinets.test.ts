import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { VaultReadResult, VaultTreeResult } from "@calcite/contract";
import { GlobalVaultStore } from "../../packages/node-agent/src/vault-store.ts";
import { buildVaultTools } from "../../packages/node-agent/src/vault-tools.ts";
import { createRpcRouterV2 } from "../../packages/rpc/src/methods-v2.ts";

function fixture(t: TestContext) {
  const workspaceDir = mkdtempSync(join(tmpdir(), "calcite-cabinet-"));
  t.after(() => rmSync(workspaceDir, { recursive: true, force: true }));
  const root = join(workspaceDir, "vault");
  const vault = new GlobalVaultStore(root);
  const router = createRpcRouterV2({ workspaceDir, vault });
  return { vault, root, router, workspaceDir };
}

const cabinet = { title: "研发", category: "实验", graphId: "g", summary: "阶段性工作" };

test("旧目录升级为文件柜，重启后身份、目录与已有版本均保留", (t) => {
  const { vault, root } = fixture(t);
  const path = "研发/实验/A.md";
  vault.mkdir("研发/实验");
  writeFileSync(join(root, path), "# 数据");
  writeFileSync(join(root, ".vault-meta.json"), JSON.stringify({
    schemaVersion: 1, files: { [path]: { hits: 7, revision: 4, history: [], tier: "core" } }, recentActivity: [],
  }));
  const first = vault.mkdir("研发", cabinet).cabinet!;
  assert.ok(first.id);
  assert.equal(vault.mkdir("研发/", cabinet).cabinet?.id, first.id);
  assert.throws(() => vault.mkdir("研发", { ...cabinet, title: "另一个部门" }), /已登记/);
  assert.notEqual(vault.mkdir("研发二", cabinet).cabinet?.id, first.id);
  const item = vault.listTree().files[0]!;
  assert.ok(item.fileId);
  assert.equal(item.tier, "core");
  assert.equal(item.hits, 7);
  assert.equal(item.revision, 4);
  const reopened = new GlobalVaultStore(root);
  assert.deepEqual(reopened.listTree().cabinets?.[0], first);
  assert.equal(reopened.listTree().cabinets?.length, 2);
  assert.equal(reopened.read("fileId://" + item.fileId, { revision: 4 })?.content, "# 数据");
  assert.equal(readFileSync(join(root, path), "utf8"), "# 数据");
});

test("移动后 ID、快照切片、双链及当前正文互不串版，删除后重建不复用旧引用", (t) => {
  const { vault, root } = fixture(t);
  const path = "实验/a.md";
  const ref = "fileId://" + vault.write({ path, content: "# 初稿\n## 数据\n甲\n## 结论\n乙", updatedBy: "作者" }).meta.fileId;
  vault.write({ path, content: "# 定稿\n## 其他\n丙", updatedBy: "审查" });
  vault.write({ path: "其他.md", content: "[[" + ref + "]]" });
  const moved = "归档/研究.md";
  vault.move(path, moved);
  const reopened = new GlobalVaultStore(root);
  const snap = reopened.read(ref, { revision: 1, section: "数据" })!;
  assert.equal(snap.content, "## 数据\n甲");
  assert.equal(snap.meta.path, moved);
  assert.equal(snap.meta.title, "初稿");
  assert.equal(snap.meta.revision, 1);
  assert.equal(snap.meta.updatedBy, "作者");
  assert.equal(snap.backlinks[0]?.sourcePath, "其他.md");
  assert.equal(reopened.read(ref)?.meta.revision, 2);
  assert.equal(reopened.outline(ref)?.meta.title, "定稿");
  assert.equal(reopened.history(ref)[0]?.revision, 1);
  assert.throws(() => reopened.move(moved, "其他.md"), /已存在/);
  assert.throws(() => reopened.read(ref, { revision: 1.5 }), /正整数/);
  assert.throws(() => reopened.read(moved, { revision: 3 }), /不可用/);
  reopened.delete(moved);
  reopened.write({ path: moved, content: "不同的文件" });
  assert.equal(reopened.read(ref), null);
});

test("过期版本及外部编辑不能悄悄替换审阅内容", (t) => {
  const { vault, root } = fixture(t);
  const path = "a.md";
  for (let i = 1; i <= 10; i++) vault.write({ path, content: String(i) });
  assert.throws(() => vault.read(path, { revision: 1 }), /不可用/);
  writeFileSync(join(root, path), "外部修改");
  assert.throws(() => vault.read(path, { revision: 10 }), /不可用/);
  assert.equal(vault.read(path)?.meta.revision, 11);
  assert.equal(vault.read(path, { revision: 9 })?.content, "9");
});

test("拒绝非法目录、空类别、链接越界及损坏索引，保留已有正文", (t) => {
  const { vault, root, workspaceDir } = fixture(t);
  assert.throws(() => vault.mkdir("../别处", cabinet));
  assert.throws(() => vault.mkdir("待办", { ...cabinet, category: " " }), /类别/);
  assert.equal(existsSync(join(root, "待办")), false);
  const other = join(workspaceDir, "other");
  mkdirSync(other);
  symlinkSync(other, join(root, "alias"), process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => vault.mkdir("alias/越界", cabinet), /链接/);
  assert.equal(existsSync(join(other, "越界")), false);
  vault.write({ path: "资料.md", content: "原文" });
  writeFileSync(join(root, ".vault-meta.json"), "{");
  assert.throws(() => vault.write({ path: "资料.md", content: "新内容" }), /恢复/);
  assert.equal(readFileSync(join(root, "资料.md"), "utf8"), "原文");
});

test("建柜 RPC 显式选择档案模板，重复初始化保留计划，非法模板不落盘",async t=>{
  const {vault,router}=fixture(t);
  const create=(folder:string,template:string)=>router.dispatch({method:"vault.mkdir",params:{folder,cabinet,template}});
  vault.write({path:"研发/工作计划.md",content:"保留此文"});
  for (const kind of ["jurisdiction","headquarters"]) {
    const folder=kind==="jurisdiction"?"研发":"总部";
    const result=await create(folder,kind);
    assert.ok(!("error" in result),JSON.stringify(result));
    assert.ok(vault.listTree().files.filter(f=>f.folder===folder).length>=4);
    assert.ok(!("error" in await create(folder,kind)));
  }
  assert.equal(vault.read("研发/工作计划.md")?.content,"保留此文");
  assert.ok("error" in await create("未知","other"));
  assert.equal(vault.listTree().cabinets?.length,2);
});

test("RPC 和只读 Agent 工具看到同一文件柜及指定版本", async (t) => {
  const { router, vault } = fixture(t);
  const rpc = async (method: string, params: Record<string, unknown>) => {
    const response = await router.dispatch({ method, params });
    if ("error" in response) throw new Error(response.error.message);
    return response.result;
  };
  await assert.rejects(rpc("vault.mkdir", { folder: "正式", cabinet: { title: "无类别" } }), /参数/);
  await rpc("vault.mkdir", { folder: "正式", cabinet });
  const path = "正式/数据.txt";
  await rpc("vault.write", { path, content: "初稿" });
  await rpc("vault.write", { path, content: "定稿" });
  const tree = await rpc("vault.tree", {}) as VaultTreeResult;
  assert.equal(tree.cabinets?.[0]?.title, "研发");
  const ref = "fileId://" + tree.files[0]!.fileId;
  const read = await rpc("vault.read", { path: ref, revision: 1 }) as VaultReadResult;
  assert.equal(read.content, "初稿");
  const tools = buildVaultTools({ vault, readOnly: true });
  const execute = async (name: string, args: Record<string, unknown>) =>
    (await tools.find((tool) => tool.name === name)!.execute("tc", args, undefined, undefined, undefined as never)).details;
  const listing = await execute("vault_tree", {}) as { files: { ref: string }[]; cabinets: unknown[] };
  assert.deepEqual(listing.cabinets, tree.cabinets);
  assert.equal(listing.files[0]?.ref, ref);
  assert.equal((await execute("vault_read", { path: ref, revision: 1 }) as VaultReadResult).content, "初稿");
});
