import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { compileGraphV2 } from "@calcite/graph";
import { DefaultExecutorFactoryV2, GlobalKnowledgeLibrary, GlobalVaultStore } from "@calcite/node-agent";
import { PrefabRegistry } from "@calcite/prefab";
import type { KnowledgeNodeConfig } from "@calcite/contract";

function fixture(t: TestContext) {
  const ws = mkdtempSync(join(tmpdir(), "calcite-library-nodes-"));
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const vault = new GlobalVaultStore(join(ws, "vault"));
  const books = new GlobalKnowledgeLibrary(join(ws, "books"));
  const registry = new PrefabRegistry({ workspaceDir: ws });
  const factory = new DefaultExecutorFactoryV2({ vault, knowledgeLibrary: books, agentDir: join(ws, "agent") });
  async function run(kind: "library" | "cabinet", input: string, config: Partial<KnowledgeNodeConfig> = {}) {
    const prefabId = "builtin:knowledge-" + kind;
    const compiled = compileGraphV2({
      schemaVersion: 2, id: "library", name: "library", version: 1, profileTags: [],
      maxLoopCount: 5, blackboard: {}, edges: {},
      nodes: {
        index: {
          uid: "index", prefabId, primitive: "script", lifecycle: "active", execMode: "active",
          overrides: Object.keys(config).length ? { knowledge: { storeKind: kind, ...config } } : {},
        },
      },
    }, registry);
    const node = compiled.nodes.index!;
    const executor = await factory.create(node, {
      workspaceDir: ws, graphId: "library", runId: "run", branchId: "main",
    });
    return executor.execute({ node, input, entry: 1, blackboardSlice: {}, cwd: ws });
  }
  return { run, vault, books };
}

test("文件柜预制件通过真实工厂读取嵌套目录，隔离相似路径，不输出整篇正文", async t => {
  const { vault, run } = fixture(t);
  const cabinet = vault.mkdir("项目/研发", { title: "研发", category: "计划" }).cabinet!;
  const config = { cabinetId: cabinet.id };
  assert.match((await run("cabinet", "", config)).content, /暂无资料/);
  vault.mkdir("项目/研发二", { title: "研发", category: "计划" });
  vault.write({ path: "项目/研发二/归档.md", content: "# 归档\n迭代：别的部门" });
  const { meta } = vault.write({ path: "项目/研发/方案/新计划.md", content: "# 新计划\n迭代：当前任务\n完整正文不应带出" });
  const index = await run("cabinet", "", config);
  assert.equal(index.error, undefined);
  assert.match(index.content, /方案\/新计划\.md/);
  assert.doesNotMatch(index.content, /归档|当前任务|完整正文/);
  const hit = await run("cabinet", "迭代", config);
  assert.equal(hit.portOutputs?.context?.content, hit.content);
  assert.ok(meta.fileId && hit.content.includes("fileId://" + meta.fileId));
  assert.match(hit.content, /当前任务/);
  assert.doesNotMatch(hit.content, /归档|别的部门|完整正文/);
  vault.move(meta.path, "项目/研发二/移交.md");
  assert.match((await run("cabinet", "迭代", config)).content, /未找到相关资料/);
});

test("缺失或过期的文件柜不能回退到全馆检索", async t => {
  const { run, vault } = fixture(t);
  vault.write({ path: "独立.md", content: "不应返回" });
  for (const config of [{}, { cabinetId: "stale", cabinetTitle: "旧柜" }]) {
    const result = await run("cabinet", "", config);
    assert.equal(result.content, "");
    assert.match(result.error ?? "", /文件柜/);
  }
});

test("知识库节点联查专著、文件柜、独立文件，统一限制输出条数", async t => {
  const { run, vault, books } = fixture(t);
  books.upsertBook({ bookId: "guide", title: "开发指南" });
  books.upsertEntry({ bookId: "guide", kind: "rule", key: "review", title: "迭代标准", content: "先验证。" });
  vault.mkdir("开发", { title: "开发", category: "文档" });
  vault.write({ path: "开发/验收.md", content: "# 迭代验收" });
  vault.write({ path: "清单.md", content: "# 迭代清单" });
  const index = await run("library", "");
  assert.equal(index.error, undefined);
  assert.match(index.content, /开发指南/);
  assert.match(index.content, /清单\.md/);
  assert.match(index.content, /开发\/验收\.md/);
  const hits = await run("library", "迭代", { topK: 2 });
  assert.equal(hits.content.split("\n- ").length, 3);
  assert.match(hits.content, /guide \/ review/);
  assert.match(hits.content, /fileId:\/\//);
});
