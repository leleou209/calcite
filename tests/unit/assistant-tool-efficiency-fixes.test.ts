/**
 * 回归套件：AI 助手实机全工具效能基准中暴露的 4 组短板修复核验。
 * 1. validate_ops / GraphEditor：update_edge / patch_node_overrides / update_graph_meta 缺失 patch 时零裸异常崩溃并给清晰修复提示；
 * 2. browse_directory / read_workspace_file / search_workspace_files：自动剥离前导 `@`（兼容 `@workspace` / `@samples`）；
 * 3. inspect_environment 并发探测 & probeExternalAgent 纯 JS PATH 快速失败（无 where.exe 阻塞）；
 * 4. manage_triggers 平铺 cron 归一与示例报错、update_goal_checklist 增量更新省略 title 自动继承、
 *    vault_tree 过滤态 formatCounts 对齐、inspect_blackboard 结构化空黑板输出。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AssistantGoalStore,
  InMemoryProposalSink,
  buildAssistantTools,
  createUpdateGoalChecklistTool,
  summarizeToolResult,
} from "@calcite/copilot";
import { GraphPackageStore } from "@calcite/graph";
import { GlobalVaultStore, probeExternalAgent } from "@calcite/node-agent";
import { PrefabRegistry } from "@calcite/prefab";
import { MountRegistry } from "../../apps/daemon/src/mount-registry.ts";
import { createWorkspaceFileReaders } from "../../apps/daemon/src/modules/assistant/media-selection-port.ts";
import { validateTriggerConfig } from "../../apps/daemon/src/triggers/validation.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function parseResult(raw: unknown): { text: string; json?: Record<string, unknown>; isError: boolean } {
  const content = (raw as { content?: Array<{ type: string; text?: string }> })?.content ?? [];
  const text = content.find((c) => c.type === "text")?.text ?? "";
  const explicitErr = (raw as { isError?: boolean })?.isError === true;
  if (explicitErr || text.startsWith("ERROR:")) return { text, isError: true };
  try {
    return { text, json: JSON.parse(text) as Record<string, unknown>, isError: false };
  } catch {
    return { text, isError: false };
  }
}

test("1. validate_ops 对 update_edge / patch_node_overrides / update_graph_meta 缺失 patch 零崩溃并给结构化修复提示", async () => {
  const ws = makeTempDir("calcite-val-ops-");
  try {
    const store = new GraphPackageStore(ws);
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    store.commitVersion({
      schemaVersion: 2,
      id: "g_ops",
      name: "g_ops",
      version: 1,
      profileTags: [],
      maxLoopCount: 5,
      blackboard: {},
      nodes: {
        a: { uid: "a", primitive: "source", prefabId: "builtin:source-text", overrides: {}, lifecycle: "active", execMode: "active" },
        b: { uid: "b", primitive: "sink", prefabId: "builtin:sink-preview", overrides: {}, lifecycle: "active", execMode: "active" },
      },
      edges: {
        e1: { id: "e1", from: "a", to: "b", kind: "required", enabled: true },
      },
    });

    const tools = buildAssistantTools({
      graphId: "g_ops",
      store,
      prefabs,
      sink: new InMemoryProposalSink(),
      permissionTier: "autonomous",
      includeBatchGraphTools: true,
    });
    const validateOps = tools.find((t) => t.name === "validate_ops")!;

    // 复现基准实测的误传 edge 而非 patch
    const rEdge = parseResult(
      await validateOps.execute(
        "v1",
        { ops: [{ op: "update_edge", id: "e1", edge: { toPort: "in" } }], mode: "compile" },
        undefined,
        undefined,
        {} as never,
      ),
    );
    assert.equal(rEdge.isError, false, "应返回结构化诊断包，而非抛出原生 TypeError");
    assert.equal(rEdge.json?.ok, false);
    const edgeErrMsg = JSON.stringify(rEdge.json?.errors ?? []);
    assert.doesNotMatch(edgeErrMsg, /Cannot convert undefined or null to object/i);
    assert.match(edgeErrMsg, /patch/);
    assert.match(edgeErrMsg, /edge/);

    // patch_node_overrides 误传 overrides 而非 patch
    const rNode = parseResult(
      await validateOps.execute(
        "v2",
        { ops: [{ op: "patch_node_overrides", uid: "a", overrides: { label: "X" } }], mode: "compile" },
        undefined,
        undefined,
        {} as never,
      ),
    );
    assert.equal(rNode.isError, false);
    assert.equal(rNode.json?.ok, false);
    assert.match(JSON.stringify(rNode.json?.errors ?? []), /patch.*overrides|overrides/);

    // update_graph_meta 缺失 patch
    const rMeta = parseResult(
      await validateOps.execute(
        "v3",
        { ops: [{ op: "update_graph_meta" }], mode: "compile" },
        undefined,
        undefined,
        {} as never,
      ),
    );
    assert.equal(rMeta.isError, false);
    assert.equal(rMeta.json?.ok, false);
    assert.match(JSON.stringify(rMeta.json?.errors ?? []), /patch/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("2. browse_directory / read_workspace_file / search_workspace_files 统一兼容前导 `@` 挂载别名", async () => {
  const ws = makeTempDir("calcite-alias-ws-");
  const ext = makeTempDir("calcite-alias-ext-");
  try {
    mkdirSync(join(ws, "src"), { recursive: true });
    writeFileSync(join(ws, "src", "hello.ts"), "export const GREETING = 'hello_calcite';\n", "utf8");
    writeFileSync(join(ext, "ref.md"), "# Ref Doc\nmarker_ext_99\n", "utf8");

    const mounts = new MountRegistry(ws);
    mounts.add({ alias: "samples", path: ext, kind: "docs", access: "readonly", label: "Samples" });
    const readers = createWorkspaceFileReaders({ mounts });

    const seenBrowseAliases: string[] = [];
    const store = new GraphPackageStore(ws);
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    store.commitVersion({
      schemaVersion: 2, id: "g_alias", name: "g_alias", version: 1, profileTags: [], maxLoopCount: 5, blackboard: {}, nodes: {}, edges: {},
    });

    const tools = buildAssistantTools({
      graphId: "g_alias",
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
        listConfiguredModels: () => ({ models: [] }),
        browseDirectory: (inp) => {
          const alias = (inp as { alias: string }).alias;
          seenBrowseAliases.push(alias);
          return mounts.tree({ ...(inp as Record<string, unknown>), alias });
        },
        readWorkspaceFile: (inp) => readers.readWorkspaceFile(inp as Parameters<typeof readers.readWorkspaceFile>[0]),
        searchWorkspaceFiles: (inp) => readers.searchWorkspaceFiles(inp as Parameters<typeof readers.searchWorkspaceFiles>[0]),
      },
    });

    const browse = tools.find((t) => t.name === "browse_directory")!;
    const read = tools.find((t) => t.name === "read_workspace_file")!;
    const search = tools.find((t) => t.name === "search_workspace_files")!;

    const bWs = parseResult(await browse.execute("b1", { alias: "@workspace", depth: 2 }, undefined, undefined, {} as never));
    assert.equal(bWs.isError, false, bWs.text);
    assert.equal(seenBrowseAliases[0], "workspace");

    const bExt = parseResult(await browse.execute("b2", { alias: "@samples", depth: 2 }, undefined, undefined, {} as never));
    assert.equal(bExt.isError, false, bExt.text);
    assert.equal(seenBrowseAliases[1], "samples");

    const rExt = parseResult(await read.execute("r1", { alias: "@samples", relativePath: "ref.md" }, undefined, undefined, {} as never));
    assert.equal(rExt.isError, false, rExt.text);
    assert.match(rExt.text, /marker_ext_99/);

    const sWs = parseResult(await search.execute("s1", { alias: "@workspace", query: "hello_calcite" }, undefined, undefined, {} as never));
    assert.equal(sWs.isError, false, sWs.text);
    assert.equal(sWs.json?.matchCount, 1);

    // 直接调用底层 reader 传 @samples 也必须自动归一
    const directRead = readers.readWorkspaceFile({ alias: "@samples", relativePath: "ref.md" }) as { content: string };
    assert.match(directRead.content, /marker_ext_99/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(ext, { recursive: true, force: true });
  }
});

test("3. inspect_environment 并发探测 & probeExternalAgent 缺失命令纯 JS 快速返回", async () => {
  const ws = makeTempDir("calcite-perf-");
  try {
    const store = new GraphPackageStore(ws);
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    store.commitVersion({
      schemaVersion: 2, id: "g_perf", name: "g_perf", version: 1, profileTags: [], maxLoopCount: 5, blackboard: {}, nodes: {}, edges: {},
    });

    let capsStarted = 0;
    let envsStarted = 0;
    const tools = buildAssistantTools({
      graphId: "g_perf",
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
        listConfiguredModels: () => ({ models: [] }),
        environment: {
          capabilities: async () => {
            capsStarted = Date.now();
            await new Promise((r) => setTimeout(r, 80));
            return { summary: { ready: 1 } };
          },
          listEnvironments: async () => {
            envsStarted = Date.now();
            await new Promise((r) => setTimeout(r, 80));
            return [{ id: "host" }];
          },
        },
      },
    });
    const inspectEnv = tools.find((t) => t.name === "inspect_environment")!;
    const t0 = Date.now();
    const res = parseResult(await inspectEnv.execute("e1", { scope: "all" }, undefined, undefined, {} as never));
    const elapsed = Date.now() - t0;
    assert.equal(res.isError, false);
    assert.ok(Math.abs(capsStarted - envsStarted) < 40, `capabilities 与 listEnvironments 应并发启动，差值 ${Math.abs(capsStarted - envsStarted)}ms`);
    assert.ok(elapsed < 155, `并发执行总耗时应小于串行 160ms，实际 ${elapsed}ms`);

    // 缺失命令不应阻塞在 where.exe 上
    const p0 = Date.now();
    const probe = await probeExternalAgent("__calcite_nonexistent_cli_probe_999__", ["--version"], { timeoutMs: 2000, cwd: ws });
    const pMs = Date.now() - p0;
    assert.equal(probe.available, false);
    assert.ok(pMs < 150, `缺失命令纯 JS PATH 扫描应 < 150ms，实际 ${pMs}ms`);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("4. manage_triggers / update_goal_checklist / vault_tree / inspect_blackboard 易用性与一致性修复", async () => {
  const ws = makeTempDir("calcite-polish-");
  try {
    // 4a. validateTriggerConfig 报错附带清晰 schedule 示例
    assert.throws(
      () => validateTriggerConfig("schedule", Date.now(), undefined, undefined),
      /定时触发器必须提供 schedule 配置.*mode.*"cron"/,
    );

    const store = new GraphPackageStore(ws);
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    store.commitVersion({
      schemaVersion: 2, id: "g_pol", name: "g_pol", version: 1, profileTags: [], maxLoopCount: 5, blackboard: {}, nodes: {}, edges: {},
    });

    const vault = new GlobalVaultStore(join(ws, "vault"));
    vault.write({ path: "notes/a.md", content: "# A\nhello", format: "md" });
    vault.kvSet({ path: "cfg/b.kv.json", entries: { k1: "v1" } });

    let capturedTriggerSpec: Record<string, unknown> | undefined;
    const tools = buildAssistantTools({
      graphId: "g_pol",
      store,
      prefabs,
      sink: new InMemoryProposalSink(),
      permissionTier: "autonomous",
      inspect: {
        listRuns: () => [],
        runView: () => ({}),
        runTools: () => [],
        listEntries: () => [],
        readBlackboard: (_gid, _branch, threadId) =>
          threadId === "t1" ? { score: { value: 99, version: 1 } } : {},
        listConfiguredModels: () => ({ models: [] }),
        vault: vault as never,
        triggers: {
          list: () => ({ triggers: [] }),
          get: () => ({}),
          history: () => [],
          previewCron: () => ({ valid: true }),
          create: (spec) => {
            capturedTriggerSpec = spec;
            return { trigger: { id: "trg-1", ...spec } };
          },
          update: () => ({}),
          toggle: () => ({}),
          fireNow: () => ({}),
          delete: () => ({ ok: true }),
        },
      },
    });

    // 4b. manage_triggers(create) 自动归一平铺 cron/timezone/payload
    const manageTriggers = tools.find((t) => t.name === "manage_triggers")!;
    const trgRes = parseResult(
      await manageTriggers.execute(
        "t1",
        {
          action: "create",
          spec: {
            name: "Flat Cron Trigger",
            kind: "schedule",
            cron: "*/30 * * * *",
            timezone: "Asia/Shanghai",
            payload: '{"ok":true}',
          },
          confirm: true,
        },
        undefined,
        undefined,
        {} as never,
      ),
    );
    assert.equal(trgRes.isError, false, trgRes.text);
    assert.deepEqual(capturedTriggerSpec?.schedule, {
      mode: "cron",
      cron: "*/30 * * * *",
      timezone: "Asia/Shanghai",
    });
    assert.equal(capturedTriggerSpec?.payloadTemplate, '{"ok":true}');

    // 4c. update_goal_checklist 更新已有 plans[] 时省略 title 自动继承原标题
    const goalStore = new AssistantGoalStore(ws);
    const checklistTool = createUpdateGoalChecklistTool({
      store: goalStore,
      graphId: "g_pol",
      threadId: "th-1",
      objective: "自测大目标",
      maxRounds: 4,
    });
    const initChecklist = parseResult(
      await checklistTool.execute(
        "gc-1",
        {
          mode: "goal",
          goal: "全工具自测",
          plans: [
            {
              id: "P1",
              title: "核心能力验证",
              outcome: "全部跑通",
              steps: [{ id: "S1", title: "建图并试跑", status: "in_progress" }],
            },
          ],
        },
        undefined,
        undefined,
        {} as never,
      ),
    );
    assert.equal(initChecklist.isError, false, initChecklist.text);

    // 省略 P1.title 与 S1.title 仅更新状态
    const patchChecklist = parseResult(
      await checklistTool.execute(
        "gc-2",
        {
          mode: "goal",
          plans: [
            {
              id: "P1",
              status: "done",
              steps: [{ id: "S1", status: "done", note: "耗时 213ms" }],
            },
          ],
          complete: true,
        },
        undefined,
        undefined,
        {} as never,
      ),
    );
    assert.equal(patchChecklist.isError, false, patchChecklist.text);
    const savedGoal = goalStore.read("g_pol", "th-1")!;
    assert.equal(savedGoal.plans?.[0]?.title, "核心能力验证");
    assert.equal(savedGoal.plans?.[0]?.outcome, "全部跑通");
    assert.equal(savedGoal.plans?.[0]?.steps[0]?.title, "建图并试跑");
    assert.equal(savedGoal.plans?.[0]?.steps[0]?.status, "done");
    assert.equal(savedGoal.status, "completed");

    // 新建未知 Plan 且不给 title 仍报错拦截
    const badNewPlan = parseResult(
      await checklistTool.execute(
        "gc-3",
        {
          mode: "goal",
          plans: [{ id: "P_BRAND_NEW", steps: [{ id: "S_NEW", status: "pending" }] }],
        },
        undefined,
        undefined,
        {} as never,
      ),
    );
    assert.equal(badNewPlan.isError, true);
    assert.match(badNewPlan.text, /P_BRAND_NEW/);

    // 4d. vault_tree 过滤态 formatCounts 与 files[] 同口径 + 附带 allFormatCounts
    const vaultTree = tools.find((t) => t.name === "vault_tree")!;
    const vtFiltered = parseResult(await vaultTree.execute("vt1", { format: "md" }, undefined, undefined, {} as never));
    assert.equal(vtFiltered.isError, false);
    assert.equal(vtFiltered.json?.matchedFiles, 1);
    assert.equal(vtFiltered.json?.totalFiles, 2);
    assert.deepEqual(vtFiltered.json?.formatCounts, { md: 1, csv: 0, txt: 0, kv: 0 });
    assert.deepEqual(vtFiltered.json?.allFormatCounts, { md: 1, csv: 0, txt: 0, kv: 1 });

    const vtAll = parseResult(await vaultTree.execute("vt2", {}, undefined, undefined, {} as never));
    assert.deepEqual(vtAll.json?.formatCounts, { md: 1, csv: 0, txt: 0, kv: 1 });

    // 4e. inspect_blackboard 空黑板与有数据均返回结构化元信息 + 摘要准确
    const inspectBb = tools.find((t) => t.name === "inspect_blackboard")!;
    const bbEmptyRaw = await inspectBb.execute("bb1", {}, undefined, undefined, {} as never);
    const bbEmpty = parseResult(bbEmptyRaw);
    assert.equal(bbEmpty.json?.ok, true);
    assert.equal(bbEmpty.json?.scope, "branch");
    assert.equal(bbEmpty.json?.branchId, "main");
    assert.equal(bbEmpty.json?.slotCount, 0);
    assert.deepEqual(bbEmpty.json?.slots, {});
    assert.equal(summarizeToolResult("inspect_blackboard", bbEmptyRaw), "0 个槽");

    const bbThreadRaw = await inspectBb.execute("bb2", { threadId: "t1" }, undefined, undefined, {} as never);
    const bbThread = parseResult(bbThreadRaw);
    assert.equal(bbThread.json?.scope, "thread");
    assert.equal(bbThread.json?.threadId, "t1");
    assert.equal(bbThread.json?.slotCount, 1);
    assert.deepEqual(bbThread.json?.keys, ["score"]);
    assert.equal(summarizeToolResult("inspect_blackboard", bbThreadRaw), "1 个槽");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
