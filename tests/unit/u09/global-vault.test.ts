/**
 * 全局 Obsidian 式多格式记忆知识仓库（Global Vault）端到端测试。
 *
 * 覆盖：
 * 1. 四种原生格式（md / csv / txt / kv）的落盘读写、追加与原子 KV 增删改；
 * 2. Obsidian 双向链接 [[wikilink]]、反向链接 Backlinks、#标签索引与 L2 大纲切片；
 * 3. 免审批动态写入自动留存历史修订快照 + 一键回滚；
 * 4. 工作流节点工具集与右侧 AI 助手（@calcite/copilot）白名单接线；
 * 5. Daemon 全量 `vault.*` RPC 与项目 `.calcite/` 记忆一键提升至全局仓库。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GlobalKnowledgeLibrary,
  GlobalVaultStore,
  buildVaultTools,
  GLOBAL_VAULT_SIGNPOST,
} from "../../../packages/node-agent/src/index.ts";
import {
  assertAssistantToolAllowlist,
  buildAssistantTools,
  InMemoryProposalSink,
} from "../../../packages/copilot/src/index.ts";
import { GraphPackageStore } from "../../../packages/graph/src/index.ts";
import { PrefabRegistry } from "../../../packages/prefab/src/index.ts";
import { createCalciteDaemon } from "../../../apps/daemon/src/bootstrap.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("GlobalVaultStore supports md/csv/txt/kv, wikilinks/backlinks, progressive disclosure, and revision rollback", () => {
  const dir = makeTempDir("calcite-vault-core-");
  try {
    const vault = new GlobalVaultStore(dir);

    // 1. 写入四格式文件（MD 含 [[双链]] 与 #标签）
    const md1 = vault.write({
      path: "全局记忆/开发习惯.md",
      content: [
        "# 开发与沟通习惯",
        "",
        "#习惯 #全局记忆",
        "",
        "## 交付原则",
        "- 修改代码后必须同步重建 Web 与 Desktop 产物。",
        "- 参考 [[软件快捷键清单]] 与 [[全局参数]]。",
        "",
        "## 避坑提醒",
        "- Windows PowerShell 5.1 严禁使用 && 链式命令。",
      ].join("\n"),
      updatedBy: "AI 助手",
    });
    assert.equal(md1.created, true);
    assert.equal(md1.meta.format, "md");
    assert.ok(md1.meta.tags.includes("全局记忆"));

    vault.write({
      path: "手册/软件快捷键清单.csv",
      content: "软件,动作,快捷键\nBlender,渲染,F12\nFigma,导出,Ctrl+Shift+E\n",
      updatedBy: "软件操控师",
    });
    vault.append({
      path: "手册/软件快捷键清单.csv",
      csvRow: ["VSCode", "命令面板", "Ctrl+Shift+P"],
      updatedBy: "AI 助手",
    });

    vault.write({
      path: "片段/常用提示词.txt",
      content: "第一行：先查目录树再按需读正文\n",
      updatedBy: "AI 助手",
    });
    vault.append({
      path: "片段/常用提示词.txt",
      text: "第二行：跑通方法后免审批写入全局仓库",
      updatedBy: "AI 助手",
    });

    const kvRes = vault.kvSet({
      path: "配置/全局参数.kv.json",
      description: "跨项目全局偏好与默认参数",
      entries: {
        "default.shell": { value: "powershell-5.1", note: "本机默认终端" },
        "render.fps": { value: 60, note: "导出默认帧率" },
        "temp.flag": true,
      },
      updatedBy: "AI 助手",
    });
    assert.equal(kvRes.created, true);
    assert.equal(Object.keys(kvRes.kv.entries).length, 3);

    // 删除 1 个键 + 更新 1 个键
    const kvRes2 = vault.kvSet({
      path: "配置/全局参数.kv.json",
      entries: { "temp.flag": null, "render.fps": 30 },
      updatedBy: "工作台用户",
    });
    assert.equal(Object.keys(kvRes2.kv.entries).length, 2);
    assert.equal(kvRes2.kv.entries["render.fps"]?.value, 30);

    // 2. L1 目录树 + 格式计数 + 三级重要度排序（core > active > draft）
    vault.setTier("配置/全局参数.kv.json", "core", "工作台用户");
    vault.setTier("片段/常用提示词.txt", "draft", "工作台用户");
    const tree = vault.listTree();
    assert.equal(tree.totalFiles, 4);
    assert.deepEqual(tree.formatCounts, { md: 1, csv: 1, txt: 1, kv: 1 });
    assert.equal(tree.files[0]!.path, "配置/全局参数.kv.json");
    assert.equal(tree.files[0]!.tier, "core");
    assert.equal(tree.files[tree.files.length - 1]!.tier, "draft");

    // 3. L2 大纲与反向链接（开发习惯.md 引用了 软件快捷键清单.csv 与 全局参数.kv.json）
    const csvOutline = vault.outline("手册/软件快捷键清单.csv");
    assert.ok(csvOutline);
    assert.equal(csvOutline.csvRowCount, 3);
    assert.equal(csvOutline.backlinks.length, 1);
    assert.equal(csvOutline.backlinks[0]!.sourcePath, "全局记忆/开发习惯.md");

    const kvOutline = vault.outline("配置/全局参数.kv.json");
    assert.ok(kvOutline);
    assert.equal(kvOutline.backlinks.length, 1);
    assert.equal(kvOutline.kvKeys?.length, 2);

    // 4. L3 按章节读取 MD + 按键切片读取 KV + 命中计数
    const secRead = vault.read("全局记忆/开发习惯.md", { section: "避坑提醒" });
    assert.ok(secRead);
    assert.match(secRead.content, /PowerShell 5\.1/);
    assert.doesNotMatch(secRead.content, /同步重建/);
    assert.equal(secRead.meta.hits, 1);

    const kvSlice = vault.read("配置/全局参数.kv.json", { keys: ["default.shell"] });
    assert.ok(kvSlice?.kv);
    assert.deepEqual(Object.keys(kvSlice.kv.entries), ["default.shell"]);

    // 5. 免审批覆写后自动留存历史快照 + 一键回滚
    vault.write({
      path: "全局记忆/开发习惯.md",
      content: "# 被误覆盖的错误内容\n",
      updatedBy: "弱模型节点",
    });
    const hist = vault.history("全局记忆/开发习惯.md");
    assert.equal(hist.length, 1);
    assert.equal(hist[0]!.revision, 1);

    const restored = vault.rollback("全局记忆/开发习惯.md", 1, "人工回滚");
    assert.ok(restored);
    const afterRestore = vault.read("全局记忆/开发习惯.md", { recordHit: false });
    assert.ok(afterRestore);
    assert.match(afterRestore.content, /PowerShell 5\.1/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Vault AI tools work for both workflow nodes and right-side AI Assistant", async () => {
  const vaultDir = makeTempDir("calcite-vault-tools-");
  const wsDir = makeTempDir("calcite-vault-ws-");
  const kbDir = makeTempDir("calcite-vault-tools-kb-");
  try {
    assert.ok(GLOBAL_VAULT_SIGNPOST.length < 260);
    const vault = new GlobalVaultStore(vaultDir);
    const nodeTools = buildVaultTools({ vault, agentLabel: "测试节点" });
    const toolMap = new Map(nodeTools.map((t) => [t.name, t]));
    assert.deepEqual(
      [...toolMap.keys()].sort(),
      ["vault_append", "vault_kv_set", "vault_outline", "vault_read", "vault_search", "vault_tree", "vault_write"],
    );

    const exec = async (name: string, args: Record<string, unknown>) => {
      const tool = toolMap.get(name)!;
      const res = await tool.execute("tc-1", args, undefined, undefined, undefined as never);
      return res.details as Record<string, unknown>;
    };

    const w = await exec("vault_write", {
      path: "方法论/排查清单.md",
      content: "# 排查清单\n\n#排查\n\n- 第一步检查构建产物是否同步。\n",
    });
    assert.equal(w.ok, true);

    const app = await exec("vault_append", {
      path: "方法论/排查清单.md",
      section: "进阶技巧",
      text: "- 善用 [[全局映射]] 缓存高频 ID。",
    });
    assert.equal(app.ok, true);

    const s = await exec("vault_search", { query: "排查" });
    assert.equal(s.count, 1);

    // 验证右侧 AI 助手同样获得 Vault + 操机技能书 + 协同表全部工具并通过安全白名单校验
    const store = new GraphPackageStore(wsDir);
    const prefabs = new PrefabRegistry({ workspaceDir: wsDir });
    const kb = new GlobalKnowledgeLibrary(kbDir);
    const assistantTools = buildAssistantTools({
      graphId: "g-demo",
      store,
      prefabs,
      sink: new InMemoryProposalSink(),
      permissionTier: "copilot",
      inspect: {
        listRuns: () => [],
        runView: () => ({}),
        runTools: () => [],
        listEntries: () => [],
        readBlackboard: () => ({}),
        listConfiguredModels: () => [],
        vault,
        knowledgeLibrary: kb,
        collabTable: {
          list: () => [],
          get: () => ({}),
          upsertRow: () => ({}),
        },
      },
    });
    const names = assistantTools.map((t) => t.name);
    assert.ok(names.includes("vault_tree"));
    assert.ok(names.includes("vault_write"));
    assert.ok(names.includes("vault_kv_set"));
    assert.ok(names.includes("kb_catalog"));
    assert.ok(names.includes("kb_record"));
    assert.ok(names.includes("collab_table_list"));
    assert.ok(names.includes("collab_table_upsert_row"));
    assert.doesNotThrow(() => assertAssistantToolAllowlist(names));
  } finally {
    rmSync(vaultDir, { recursive: true, force: true });
    rmSync(wsDir, { recursive: true, force: true });
    rmSync(kbDir, { recursive: true, force: true });
  }
});

test("Daemon RPC exposes full vault.* surface and bridges project .calcite/ files to global vault", async () => {
  const wsDir = makeTempDir("calcite-vault-daemon-ws-");
  const vaultDir = makeTempDir("calcite-vault-daemon-dir-");
  const kbDir = makeTempDir("calcite-vault-daemon-kb-");
  mkdirSync(join(wsDir, ".calcite", "knowledge"), { recursive: true });
  writeFileSync(join(wsDir, ".calcite", "environment.md"), "# 项目环境\n\n使用 pnpm + Node 22。\n", "utf8");
  writeFileSync(
    join(wsDir, ".calcite", "knowledge", "mistake-book.json"),
    JSON.stringify({ entries: [{ title: "别用原生 select", content: "必须走 CalciteSelect", avoidRule: "禁止 <select>" }] }),
    "utf8",
  );

  const daemon = await createCalciteDaemon({
    workspaceDir: wsDir,
    vaultDir,
    knowledgeLibraryDir: kbDir,
    port: 0,
    token: "vault-rpc-test-token",
    modelService: null,
  });

  try {
    const rpc = async (method: string, params: Record<string, unknown> = {}) => {
      const resp = await daemon.router.dispatch({ id: 1, method, params });
      if ("error" in resp && resp.error) {
        throw new Error(`${method} failed: ${resp.error.message}`);
      }
      return (resp as { result: Record<string, unknown> }).result;
    };

    await rpc("vault.write", { path: "记忆/rpc笔记.md", content: "# RPC 笔记\n\n#测试\n" });
    await rpc("vault.kv_set", { path: "配置/kv.kv.json", entries: { host: "127.0.0.1" } });

    const tree = await rpc("vault.tree");
    assert.equal(tree.totalFiles, 2);

    const projFiles = await rpc("vault.project_files");
    assert.equal((projFiles.files as unknown[]).length, 2);

    // 一键将项目 mistake-book.json 提升为全局仓库 Markdown
    const promoted = await rpc("vault.promote_to_global", {
      sourcePath: ".calcite/knowledge/mistake-book.json",
    });
    const promotedMeta = promoted.meta as { path: string; format: string };
    assert.equal(promotedMeta.format, "md");

    const readPromoted = await rpc("vault.read", { path: promotedMeta.path });
    assert.match(String(readPromoted.content), /别用原生 select/);

    // 调整文件等级为 core
    const tiered = await rpc("vault.set_tier", { path: "记忆/rpc笔记.md", tier: "core" });
    assert.equal((tiered.meta as { tier: string }).tier, "core");

    // 创建工作区协同表并一键沉淀为全局 CSV
    await rpc("collab_table.create", {
      id: "tbl-promote-test",
      name: "验收台账",
      columns: [{ id: "c1", name: "项目", type: "text" }],
      rows: [{ id: "r1", cells: { c1: "双端构建验收" } }],
    });
    const promotedTbl = await rpc("vault.promote_table_to_global", { tableId: "tbl-promote-test" });
    const promotedTblMeta = promotedTbl.meta as { path: string; format: string };
    assert.equal(promotedTblMeta.format, "csv");
    const readTblCsv = await rpc("vault.read", { path: promotedTblMeta.path });
    assert.match(String(readTblCsv.content), /双端构建验收/);

    const stats = await rpc("vault.stats");
    assert.equal(stats.totalFiles, 4);
    assert.ok(Number(stats.totalHits) >= 1);
  } finally {
    await daemon.close("test_done");
    rmSync(wsDir, { recursive: true, force: true });
    rmSync(vaultDir, { recursive: true, force: true });
    rmSync(kbDir, { recursive: true, force: true });
  }
});
