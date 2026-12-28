import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  BUILTIN_TOOL_CATALOG,
  KNOWLEDGE_LIBRARY_TOOL_IDS,
  VAULT_TOOL_IDS,
  type CompiledNodePlan,
  type NodeKnowledgeAccessConfig,
} from "@calcite/contract";
import { compileGraphV2 } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import {
  GlobalKnowledgeLibrary,
  GlobalVaultStore,
  PiNodeExecutorV2,
  resolveNodeKnowledgeAccessMode,
  type PiSessionCreateArgs,
  type PiSessionLike,
} from "@calcite/node-agent";

const REPO_ROOT = resolve(import.meta.dirname, "../..");

function makeCompiledWorker(
  ws: string,
  uid: string,
  toolMode: CompiledNodePlan["config"]["toolMode"],
  knowledgeAccess?: NodeKnowledgeAccessConfig,
): CompiledNodePlan {
  const registry = new PrefabRegistry({ workspaceDir: ws });
  const compiled = compileGraphV2(
    {
      schemaVersion: 2,
      id: "g1",
      name: "g1",
      version: 1,
      profileTags: [],
      maxLoopCount: 5,
      blackboard: {},
      edges: {},
      nodes: {
        [uid]: {
          uid,
          prefabId: "builtin:agent",
          primitive: "worker",
          lifecycle: "active",
          execMode: "active",
          overrides: {
            label: uid,
            persona: "Test agent",
            toolMode,
            tools: ["read"],
            ...(knowledgeAccess ? { knowledgeAccess } : {}),
          },
        },
      },
    },
    registry,
  );
  return compiled.nodes[uid]!;
}

function createFakeSessionCapture() {
  let capturedArgs: PiSessionCreateArgs | null = null;
  const sessionFactory = async (args: PiSessionCreateArgs): Promise<PiSessionLike> => {
    capturedArgs = args;
    return {
      subscribe: () => () => {},
      prompt: async () => {},
      sendUserMessage: async () => {},
      abort: async () => {},
      dispose: () => {},
      getLastAssistantText: () => "ok",
      getSessionStats: () => ({
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        cost: 0,
      }),
    };
  };
  return {
    sessionFactory,
    getCaptured: () => capturedArgs,
  };
}

test("语义设计文档门禁：07-node-input-tool-semantics.md 存在且已被 standards README 与 AGENTS.md 索引", () => {
  const docPath = join(REPO_ROOT, "docs/standards/07-node-input-tool-semantics.md");
  assert.ok(existsSync(docPath), "缺少 07-node-input-tool-semantics.md");
  const doc = readFileSync(docPath, "utf8");
  assert.match(doc, /Push/);
  assert.match(doc, /Pull/);
  assert.match(doc, /fileId:\/\//);
  assert.match(doc, /knowledgeAccess/);

  const readme = readFileSync(join(REPO_ROOT, "docs/standards/README.md"), "utf8");
  const agents = readFileSync(join(REPO_ROOT, "AGENTS.md"), "utf8");
  assert.match(readme, /07-node-input-tool-semantics\.md/);
  assert.match(agents, /07-node-input-tool-semantics\.md/);
});

test("内置工具目录对齐：vault_* 归入 vault 文件夹，kb_* 归入 knowledge 文件夹，ToolsMcpMenu 同步展示", () => {
  const byId = new Map(BUILTIN_TOOL_CATALOG.map((item) => [item.id, item]));
  for (const id of VAULT_TOOL_IDS) {
    const item = byId.get(id);
    assert.ok(item, `缺少内置 Vault 工具：${id}`);
    assert.equal(item.category, "vault", `工具 ${id} 应归入 vault 分类而非 ${item.category}`);
  }
  for (const id of KNOWLEDGE_LIBRARY_TOOL_IDS) {
    const item = byId.get(id);
    assert.ok(item, `缺少内置 KB 工具：${id}`);
    assert.equal(item.category, "knowledge", `工具 ${id} 应归入 knowledge 分类而非 ${item.category}`);
  }

  const readTree = (relDir: string): string => {
    const dir = join(REPO_ROOT, relDir);
    const out: string[] = [];
    const walk = (curr: string): void => {
      for (const entry of readdirSync(curr, { withFileTypes: true })) {
        const full = join(curr, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(ts|tsx)$/.test(entry.name)) out.push(readFileSync(full, "utf8"));
      }
    };
    walk(dir);
    return out.join("\n");
  };
  const menu = [
    readFileSync(join(REPO_ROOT, "apps/workbench/web/src/components/ToolsMcpMenu.tsx"), "utf8"),
    readTree("apps/workbench/web/src/features/tools"),
  ].join("\n");
  assert.match(menu, /key:\s*"vault"/);
  assert.match(menu, /key:\s*"knowledge"/);
});

test("resolveNodeKnowledgeAccessMode：策略优先级与向后兼容语义", () => {
  assert.equal(resolveNodeKnowledgeAccessMode(undefined, "readwrite", false), "readwrite");
  assert.equal(resolveNodeKnowledgeAccessMode(undefined, "readonly", false), "readonly");
  assert.equal(resolveNodeKnowledgeAccessMode(undefined, "none", false), "off");
  assert.equal(resolveNodeKnowledgeAccessMode("off", "readwrite", false), "off");
  assert.equal(resolveNodeKnowledgeAccessMode("readonly", "readwrite", false), "readonly");
  assert.equal(resolveNodeKnowledgeAccessMode("readwrite", "readonly", false), "readonly");
  assert.equal(resolveNodeKnowledgeAccessMode("readwrite", "readwrite", true), "readonly");
  assert.equal(resolveNodeKnowledgeAccessMode("off", "readwrite", true), "off");
});

test("PiNodeExecutorV2：knowledgeAccess 显式控制 Vault 与 KB 工具挂载及 System Prompt 指引", async (t) => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-kb-access-"));
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const vault = new GlobalVaultStore(join(ws, "vault"));
  const library = new GlobalKnowledgeLibrary(join(ws, "books"));

  async function runWith(knowledgeAccess?: NodeKnowledgeAccessConfig, managedRun = false) {
    const cap = createFakeSessionCapture();
    const node = makeCompiledWorker(ws, "n1", "readwrite", knowledgeAccess);
    const exec = new PiNodeExecutorV2({
      node,
      ctx: { workspaceDir: ws, graphId: "g1", runId: "r1", branchId: "main",
        ...(managedRun ? { managedRun: true } : {}) },
      agentDir: join(ws, "agent"),
      vault,
      knowledgeLibrary: library,
      sessionFactory: cap.sessionFactory,
    });
    const res = await exec.execute({ node, input: "hello", entry: 1, blackboardSlice: {}, cwd: ws });
    exec.dispose();
    const args = cap.getCaptured();
    assert.ok(args, `sessionFactory 应被调用（实际 error=${res.error ?? "none"}）`);
    return {
      toolNames: new Set(args.customTools.map((tool) => tool.name)),
      systemPrompt: args.resourceLoader.getSystemPrompt() ?? "",
    };
  }

  // 1. 显式关闭：零工具挂载 + 零馆址指引
  const offRes = await runWith({ vault: "off", knowledgeLibrary: "off" });
  assert.equal(offRes.toolNames.has("vault_read"), false);
  assert.equal(offRes.toolNames.has("vault_write"), false);
  assert.equal(offRes.toolNames.has("kb_catalog"), false);
  assert.equal(offRes.toolNames.has("kb_record"), false);
  assert.doesNotMatch(offRes.systemPrompt, /vault_read|vault_write|kb_catalog|kb_record/);

  // 2. 显式只读：仅挂读工具，不挂写/操机工具，且提示词不宣称写回
  const roRes = await runWith({ vault: "readonly", knowledgeLibrary: "readonly" });
  assert.equal(roRes.toolNames.has("vault_read"), true);
  assert.equal(roRes.toolNames.has("vault_search"), true);
  assert.equal(roRes.toolNames.has("vault_write"), false);
  assert.equal(roRes.toolNames.has("vault_append"), false);
  assert.equal(roRes.toolNames.has("vault_kv_set"), false);
  assert.equal(roRes.toolNames.has("kb_catalog"), true);
  assert.equal(roRes.toolNames.has("kb_read_entry"), true);
  assert.equal(roRes.toolNames.has("kb_record"), false);
  assert.equal(roRes.toolNames.has("kb_run_recipe"), false);
  assert.match(roRes.systemPrompt, /vault_read/);
  assert.match(roRes.systemPrompt, /kb_read_entry/);
  assert.doesNotMatch(roRes.systemPrompt, /vault_write|kb_record|kb_run_recipe/);

  // 3. 缺省：保持向后兼容可读写
  const defaultRes = await runWith(undefined);
  assert.equal(defaultRes.toolNames.has("vault_read"), true);
  assert.equal(defaultRes.toolNames.has("vault_write"), true);
  assert.equal(defaultRes.toolNames.has("kb_catalog"), true);
  assert.equal(defaultRes.toolNames.has("kb_record"), true);

  // 4. 受管运行（治理 runStep）：可写 worker 也必须强制知识库/文件柜只读，不能借运行写回。
  const managedRes = await runWith(undefined, true);
  assert.equal(managedRes.toolNames.has("vault_read"), true);
  assert.equal(managedRes.toolNames.has("vault_write"), false);
  assert.equal(managedRes.toolNames.has("vault_append"), false);
  assert.equal(managedRes.toolNames.has("vault_kv_set"), false);
  assert.equal(managedRes.toolNames.has("kb_catalog"), true);
  assert.equal(managedRes.toolNames.has("kb_record"), false);
  assert.doesNotMatch(managedRes.systemPrompt, /vault_write|kb_record|kb_run_recipe/);
});

test("Inspector 与 NodeKnowledgeAccessField 接线及 UI 规范门禁", () => {
  const fieldSrc = readFileSync(
    join(REPO_ROOT, "apps/workbench/web/src/components/NodeKnowledgeAccessField.tsx"),
    "utf8",
  );
  const readInspectorTree = (relDir: string): string => {
    const dir = join(REPO_ROOT, relDir);
    const out: string[] = [];
    const walk = (curr: string): void => {
      for (const entry of readdirSync(curr, { withFileTypes: true })) {
        const full = join(curr, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(ts|tsx)$/.test(entry.name)) out.push(readFileSync(full, "utf8"));
      }
    };
    walk(dir);
    return out.join("\n");
  };
  const inspectorSrc = [
    readFileSync(join(REPO_ROOT, "apps/workbench/web/src/components/Inspector.tsx"), "utf8"),
    readInspectorTree("apps/workbench/web/src/units/inspector"),
  ].join("\n");

  assert.match(fieldSrc, /data-testid="inspector-knowledge-access"/);
  assert.match(fieldSrc, /inspector-knowledge-vault/);
  assert.match(fieldSrc, /inspector-knowledge-kb/);
  assert.doesNotMatch(fieldSrc, /<select[\s>]/i);
  assert.doesNotMatch(fieldSrc, /#(?:fff|ffffff|000|000000)\b/i);

  assert.match(inspectorSrc, /NodeKnowledgeAccessField/);
  assert.match(inspectorSrc, /setDraftPath\("knowledgeAccess"/);
});

test("PiNodeExecutorV2：受管运行剥离 app_specialist_* 工具与系统提示，普通运行保持挂载", async (t) => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-managed-app-specialist-"));
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const appSpecialists = {
    listSnapshots: () => [],
    getSnapshot: () => undefined,
    dispatch: async () => { throw new Error("managed run must not dispatch app specialist"); },
  } as never;
  async function run(managedRun: boolean) {
    const cap = createFakeSessionCapture();
    const node = makeCompiledWorker(ws, "n1", "readwrite");
    const exec = new PiNodeExecutorV2({
      node,
      ctx: { workspaceDir: ws, graphId: "g1", runId: managedRun ? "managed" : "normal", branchId: "main",
        ...(managedRun ? { managedRun: true } : {}) },
      agentDir: join(ws, "agent"),
      appSpecialists,
      sessionFactory: cap.sessionFactory,
    });
    const res = await exec.execute({ node, input: "hello", entry: 1, blackboardSlice: {}, cwd: ws });
    exec.dispose();
    const args = cap.getCaptured();
    assert.ok(args, `sessionFactory 应被调用（实际 error=${res.error ?? "none"}）`);
    return {
      toolNames: new Set(args.customTools.map((tool) => tool.name)),
      systemPrompt: args.resourceLoader.getSystemPrompt() ?? "",
    };
  }
  const normal = await run(false);
  for (const name of ["app_specialist_list", "app_specialist_dispatch", "app_specialist_status"]) {
    assert.equal(normal.toolNames.has(name), true, `普通运行应挂载 ${name}`);
  }
  assert.match(normal.systemPrompt, /应用专员派单能力/);

  const managed = await run(true);
  for (const name of ["app_specialist_list", "app_specialist_dispatch", "app_specialist_status"]) {
    assert.equal(managed.toolNames.has(name), false, `受管运行不得挂载 ${name}`);
  }
  assert.doesNotMatch(managed.systemPrompt, /应用专员派单能力/);
});
