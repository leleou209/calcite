/** Wave 11 · 全工作区感知 AI 助手（17 只读工具）与 Excalidraw 画板预制件测试。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILTIN_PREFABS, PrefabRegistry } from "@calcite/prefab";
import { GraphPackageStore } from "@calcite/graph";
import {
  ASSISTANT_TOOL_NAMES,
  assertAssistantToolAllowlist,
  buildAssistantTools,
  InMemoryProposalSink,
} from "@calcite/copilot";

test("W11-3 builtin:source-board 具备图像 + 语义双输出端口", () => {
  const board = BUILTIN_PREFABS.find((p) => p.id === "builtin:source-board");
  assert.ok(board, "应存在 builtin:source-board 预制件");
  assert.equal(board.primitive, "source");
  assert.equal(board.defaults.ports?.outputs?.length, 2);
  assert.equal(board.defaults.ports?.outputs?.[0]?.dataType, "image");
  assert.equal(board.defaults.ports?.outputs?.[1]?.dataType, "text");
});

test("W11-4 AI 助手扩展至 34 个受控领域工具并严守 P0-06 零写盘白名单", async () => {
  assert.equal(ASSISTANT_TOOL_NAMES.length, 34);
  for (const name of [
    "list_workspace_graphs",
    "list_mounts",
    "browse_directory",
    "read_workspace_file",
    "search_workspace_files",
    "read_project_context",
  ]) {
    assert.ok((ASSISTANT_TOOL_NAMES as readonly string[]).includes(name), `缺少全工作区感知工具：${name}`);
  }
  assert.throws(() => assertAssistantToolAllowlist([...ASSISTANT_TOOL_NAMES, "write"]), /越权工具/);
  assert.throws(() => assertAssistantToolAllowlist([...ASSISTANT_TOOL_NAMES, "bash"]), /越权工具/);

  const ws = mkdtempSync(join(tmpdir(), "calcite-w11-ws-"));
  try {
    const store = new GraphPackageStore(ws);
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    const tools = buildAssistantTools({
      graphId: "g1",
      store,
      prefabs,
      sink: new InMemoryProposalSink(),
      inspect: {
        listRuns: () => [],
        runView: () => ({}),
        runTools: () => [],
        listEntries: () => [],
        readBlackboard: () => ({}),
        listConfiguredModels: () => [],
        listWorkspaceGraphs: () => [{ graphId: "g1", name: "主图" }, { graphId: "g2", name: "草图2" }],
        listMounts: () => ({ workspaceDir: ws, mounts: [{ alias: "obsidian", label: "Obsidian库", access: "readonly" }] }),
        browseDirectory: (i) => ({ alias: i.alias, entries: [{ name: "arch.excalidraw.md", kind: "file" }] }),
        readWorkspaceFile: (i) => ({ uri: `mount://${i.alias}/${i.relativePath}`, content: "# 架构说明", totalLines: 1 }),
        searchWorkspaceFiles: (i) => ({ alias: i.alias, query: i.query, matchCount: 1, matches: [{ relativePath: "a.ts", line: 3, text: "hello" }] }),
        readProjectContext: (i) => ({ file: i.file, exists: true, content: "Windows + Electron 44" }),
      },
    });
    assert.equal(tools.length, 34);

    const byName = new Map(tools.map((t) => [t.name, t]));
    const callTool = async (name: string, params: Record<string, unknown>) => {
      const t = byName.get(name)!;
      const res = await t.execute("call-1", params as never, undefined as never, undefined as never, undefined as never);
      return JSON.parse((res.content[0] as { text: string }).text);
    };

    const graphs = await callTool("list_workspace_graphs", {});
    assert.equal(graphs.length, 2);
    const mounts = await callTool("list_mounts", {});
    assert.equal(mounts.mounts[0].alias, "obsidian");
    const tree = await callTool("browse_directory", { alias: "obsidian" });
    assert.equal(tree.entries[0].name, "arch.excalidraw.md");
    const file = await callTool("read_workspace_file", { alias: "workspace", relativePath: "README.md" });
    assert.match(file.content, /架构说明/);
    const search = await callTool("search_workspace_files", { query: "hello" });
    assert.equal(search.matchCount, 1);
    const ctx = await callTool("read_project_context", { scope: "project", file: "environment.md" });
    assert.match(ctx.content, /Electron 44/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
