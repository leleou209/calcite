import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ASSISTANT_EXTRA_TOOL_NAMES,
  ASSISTANT_GOVERNANCE_SWARM_TOOL_NAMES,
  ASSISTANT_GOVERNANCE_TOOL_NAMES,
  ASSISTANT_TOOL_NAMES,
  GRAPH_OP_SPEC,
  InMemoryProposalSink,
  assertAssistantGovernanceAllowlist,
  assertAssistantToolAllowlist,
  buildAssistantGovernanceTools,
  buildAssistantTools,
  renderAssistantSystemPrompt,
  scopeGovernanceView,
  summarizeToolResult,
  type AssistantGovernanceHost,
  type AssistantInspectPorts,
  type AssistantPermissionTier,
} from "@calcite/copilot";
import { GraphEditor, GraphPackageStore } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function parseResult(raw: { content: Array<{ type: string; text?: string }> }): {
  isError: boolean;
  text: string;
  json: Record<string, unknown> | null;
} {
  const text = raw.content[0]?.text ?? "";
  if (text.startsWith("ERROR:")) {
    return { isError: true, text, json: null };
  }
  try {
    return { isError: false, text, json: JSON.parse(text) as Record<string, unknown> };
  } catch {
    return { isError: false, text, json: null };
  }
}

async function makeGraphWorkspace(): Promise<{
  dir: string;
  store: GraphPackageStore;
  prefabs: PrefabRegistry;
  graphId: string;
}> {
  const dir = tmp("calcite-assistant-v2-");
  const prefabs = new PrefabRegistry({ workspaceDir: dir });
  prefabs.loadAll();
  const store = new GraphPackageStore(dir);
  const editor = new GraphEditor({ store, prefabs });
  const graphId = "g-upgrade";
  const applied = await editor.apply(graphId, {
    baseVersion: 0,
    idempotencyKey: "boot-upgrade-graph",
    ops: [
      {
        op: "instantiate_prefab",
        uid: "trig_1",
        prefabId: "builtin:trigger-schedule",
        overrides: { label: "每日巡检触发器" },
      },
      {
        op: "instantiate_prefab",
        uid: "worker_v2",
        prefabId: "builtin:engineer",
        overrides: {
          label: "Node v2 工程师",
          socketizedParams: ["style"],
          exposedControls: [
            { key: "style", label: "风格", type: "text", defaultValue: "严谨", socketable: true, showOnCard: true },
          ],
          knowledgeAccess: { vault: "readwrite", knowledgeLibrary: "readonly" },
          cliToolKits: ["ffmpeg"],
          mcpServers: ["local-docs"],
          cabinetMounts: ["cab-arch"],
        },
      },
      {
        op: "add_edge",
        edge: { id: "e-trig", from: "trig_1", fromPort: "out", to: "worker_v2", toPort: "in", kind: "required", enabled: true },
      },
    ],
  });
  assert.equal(applied.ok, true);
  return { dir, store, prefabs, graphId };
}

function makeInspectStub(): {
  inspect: AssistantInspectPorts;
  calls: Array<{ name: string; input: unknown }>;
} {
  const calls: Array<{ name: string; input: unknown }> = [];
  const inspect: AssistantInspectPorts = {
    listRuns: () => [],
    runView: () => ({}),
    runTools: () => [],
    listEntries: () => [],
    readBlackboard: () => ({}),
    listConfiguredModels: () => ({ models: [] }),
    manageWorkbenchAssets: (input) => {
      calls.push({ name: "manageWorkbenchAssets", input });
      if (input.action === "list_versions") return { action: "list_versions", versions: [{ version: 1 }, { version: 2 }] };
      if (input.action === "list_branches") return { action: "list_branches", branches: [{ id: "main" }, { id: "exp-1" }] };
      if (input.action === "fork_branch") return { action: "fork_branch", branchId: "exp-2" };
      if (input.action === "diff_branch") return { action: "diff_branch", report: { diffCount: 1 } };
      if (input.action === "restore_version") return { action: "restore_version", targetVersion: input.targetVersion };
      return { action: input.action, ok: true };
    },
    collabTable: {
      list: () => [{ id: "t1", name: "任务表" }],
      get: (id) => ({ id, name: "任务表", columns: [], rows: [] }),
      create: (input) => {
        calls.push({ name: "collabTable.create", input });
        return { id: input.id ?? "tbl-new", name: input.name, columns: input.columns ?? [], rows: [] };
      },
      upsertRow: (input) => ({ id: "r1", cells: input.cells }),
    },
    triggers: {
      list: () => ({
        items: [
          {
            id: "trig-wh-1",
            name: "外部回调",
            kind: "webhook",
            enabled: true,
            secret: "SHOULD_BE_STRIPPED",
            runtime: { webhookSecretMasked: "wh_****99", rawSecret: "DO_NOT_LEAK" },
          },
        ],
      }),
      get: (id) => ({ item: { id, secret: "HIDDEN" }, history: [] }),
      create: (spec) => {
        calls.push({ name: "triggers.create", input: spec });
        return { item: { id: "trig-new", ...spec } };
      },
      update: (id, patch) => ({ item: { id, ...patch } }),
      delete: (id) => ({ deleted: true, triggerId: id }),
      toggle: (id, enabled) => ({ item: { id, enabled } }),
      fireNow: (id, opts) => ({ id, fired: true, ...opts }),
      history: () => [{ id: "h1", status: "succeeded" }],
      previewCron: (input) => ({ cron: input.cron, nextFires: ["2026-12-24T09:00:00Z", "2026-12-25T09:00:00Z"] }),
    },
    environment: {
      capabilities: (opts) => {
        calls.push({ name: "environment.capabilities", input: opts });
        return { profile: { platform: "win32" }, checks: [{ id: "node", status: "ready" }] };
      },
      listEnvironments: () => ({ environments: [{ id: "host-default", kind: "host" }], emergencyStopped: false }),
    },
    terminals: {
      list: () => [{ id: "term-1", title: "Dev Shell", shell: "powershell", status: "running" }],
      read: (sessionId, afterSeq) => ({
        sessionId,
        afterSeq,
        data: "x".repeat(12_000),
      }),
    },
  };
  return { inspect, calls };
}

test("认知基座与预制件/节点自省：覆盖 18 类 NodeClass、Node v2 socketizedParams、trigger 与 knowledgeAccess，且零泄露 annotation.notes", async () => {
  const { dir, store, prefabs, graphId } = await makeGraphWorkspace();
  try {
    assert.match(GRAPH_OP_SPEC, /18 类 nodeClass/);
    assert.match(GRAPH_OP_SPEC, /trigger（画布自动化触发器/);
    assert.match(GRAPH_OP_SPEC, /collection（集合与资源篮/);
    assert.match(GRAPH_OP_SPEC, /param:<key>/);
    assert.match(GRAPH_OP_SPEC, /knowledgeAccess/);

    const tools = buildAssistantTools({
      graphId,
      store,
      prefabs,
      sink: new InMemoryProposalSink(),
      permissionTier: "copilot",
    });
    const listPrefabs = tools.find((t) => t.name === "list_prefabs")!;
    const inspectNode = tools.find((t) => t.name === "inspect_node")!;

    // 1. list_prefabs 支持按 trigger / collection 检索，且完整手册绝不泄露 annotation.notes
    const trigList = parseResult(
      (await listPrefabs.execute("c1", { nodeClass: "trigger" }, undefined, undefined, {} as never)) as never,
    );
    assert.equal(trigList.isError, false);
    assert.ok(Array.isArray(trigList.json));
    assert.equal((trigList.json as unknown as Array<{ id: string }>).length, 3);

    const trigManual = parseResult(
      (await listPrefabs.execute("c2", { prefabId: "builtin:trigger-schedule" }, undefined, undefined, {} as never)) as never,
    );
    assert.equal(trigManual.isError, false);
    assert.equal(trigManual.json?.nodeClass, "trigger");
    assert.ok(trigManual.json?.defaults && typeof (trigManual.json.defaults as Record<string, unknown>).trigger === "object");
    assert.doesNotMatch(trigManual.text, /annotation/, "预制件手册不得泄露人类注释 annotation.notes");

    // 2. inspect_node 暴露 Node v2 socketizedParams / knowledgeAccess / cliToolKits / mcpServers / cabinetMounts
    const inspected = parseResult(
      (await inspectNode.execute("c3", { uid: "worker_v2" }, undefined, undefined, {} as never)) as never,
    );
    assert.equal(inspected.isError, false);
    assert.deepEqual(inspected.json?.socketizedParams, ["style"]);
    assert.deepEqual(inspected.json?.knowledgeAccess, { vault: "readwrite", knowledgeLibrary: "readonly" });
    assert.deepEqual(inspected.json?.cliToolKits, ["ffmpeg"]);
    assert.deepEqual(inspected.json?.mcpServers, ["local-docs"]);
    assert.deepEqual(inspected.json?.cabinetMounts, ["cab-arch"]);

    const trigInspected = parseResult(
      (await inspectNode.execute("c4", { uid: "trig_1" }, undefined, undefined, {} as never)) as never,
    );
    assert.equal(trigInspected.isError, false);
    assert.equal(trigInspected.json?.nodeClass, "trigger");
    assert.ok(trigInspected.json?.trigger && typeof trigInspected.json.trigger === "object");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("新版扩展工具库（分支/版本、触发器、环境与终端只读、协同建表）完整权限分层与安全脱敏", async () => {
  const { dir, store, prefabs, graphId } = await makeGraphWorkspace();
  try {
    const buildForTier = (tier: AssistantPermissionTier) => {
      const stub = makeInspectStub();
      const tools = buildAssistantTools({
        graphId,
        store,
        prefabs,
        sink: new InMemoryProposalSink(),
        inspect: stub.inspect,
        permissionTier: tier,
      });
      assertAssistantToolAllowlist(tools.map((t) => t.name));
      return {
        calls: stub.calls,
        exec: async (name: string, params: Record<string, unknown>) => {
          const tool = tools.find((t) => t.name === name);
          assert.ok(tool, `缺少工具 ${name}`);
          return parseResult((await tool.execute("tc", params, undefined, undefined, {} as never)) as never);
        },
        has: (name: string) => tools.some((t) => t.name === name),
      };
    };

    // 基础工具常量数量与扩展白名单校验
    assert.equal(ASSISTANT_TOOL_NAMES.length, 34);
    assert.ok(ASSISTANT_EXTRA_TOOL_NAMES.has("manage_triggers"));
    assert.ok(ASSISTANT_EXTRA_TOOL_NAMES.has("inspect_environment"));
    assert.ok(ASSISTANT_EXTRA_TOOL_NAMES.has("inspect_terminals"));
    assert.ok(ASSISTANT_EXTRA_TOOL_NAMES.has("collab_table_create"));

    // 1. readonly 档位：只读动作放行，写动作拦截，collab_table_create 不挂载
    const ro = buildForTier("readonly");
    assert.equal(ro.has("collab_table_create"), false);
    assert.equal((await ro.exec("manage_workbench_assets", { action: "list_versions" })).isError, false);
    assert.equal((await ro.exec("manage_workbench_assets", { action: "list_branches" })).isError, false);
    assert.equal((await ro.exec("manage_workbench_assets", { action: "diff_branch", branchB: "exp-1" })).isError, false);
    assert.equal((await ro.exec("manage_workbench_assets", { action: "fork_branch", confirm: true })).isError, true);
    assert.equal((await ro.exec("manage_workbench_assets", { action: "restore_version", targetVersion: 1, confirm: true })).isError, true);

    const trigListRo = await ro.exec("manage_triggers", { action: "list" });
    assert.equal(trigListRo.isError, false);
    assert.doesNotMatch(trigListRo.text, /SHOULD_BE_STRIPPED|DO_NOT_LEAK/, "Webhook 明文密钥必须被剥离");
    assert.match(trigListRo.text, /wh_\*\*\*\*99/, "脱敏掩码应保留");
    assert.equal((await ro.exec("manage_triggers", { action: "preview_cron", cron: "0 9 * * *" })).isError, false);
    assert.equal((await ro.exec("manage_triggers", { action: "toggle", triggerId: "trig-wh-1", enabled: false, confirm: true })).isError, true);

    assert.equal((await ro.exec("inspect_environment", { scope: "all" })).isError, false);
    assert.equal((await ro.exec("inspect_terminals", { action: "list" })).isError, false);
    const termRead = await ro.exec("inspect_terminals", { action: "read", sessionId: "term-1" });
    assert.equal(termRead.isError, false);
    assert.equal(termRead.json?.truncated, true, "长终端输出必须截断防止撑爆上下文");

    // 2. copilot 档位：写操作需 confirm=true，传 confirm=true 成功
    const cp = buildForTier("copilot");
    assert.equal(cp.has("collab_table_create"), true);
    assert.equal((await cp.exec("manage_workbench_assets", { action: "fork_branch" })).isError, true);
    assert.equal((await cp.exec("manage_workbench_assets", { action: "fork_branch", confirm: true })).isError, false);
    assert.equal((await cp.exec("manage_triggers", { action: "toggle", triggerId: "trig-wh-1", enabled: false })).isError, true);
    assert.equal((await cp.exec("manage_triggers", { action: "toggle", triggerId: "trig-wh-1", enabled: false, confirm: true })).isError, false);
    const createdTrig = await cp.exec("manage_triggers", {
      action: "create",
      spec: { name: "晨报", kind: "schedule", schedule: { mode: "cron", cron: "0 8 * * *" } },
      confirm: true,
    });
    assert.equal(createdTrig.isError, false);
    const createdTable = await cp.exec("collab_table_create", {
      name: "发布清单",
      columns: [{ name: "模块", type: "text" }, { name: "状态", type: "status" }],
    });
    assert.equal(createdTable.isError, false);

    // 3. bypass 档位：免确认执行高影响资产与触发器操作
    const bp = buildForTier("bypass");
    assert.equal((await bp.exec("manage_workbench_assets", { action: "restore_version", targetVersion: 1 })).isError, false);
    assert.equal((await bp.exec("manage_triggers", { action: "fire_now", triggerId: "trig-wh-1", dryRun: true })).isError, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Swarm 治理工具升级：governance_board_post / governance_steer 与 governance_view 留言板投影及身份防伪造", async () => {
  const endpoint = { rootGraphId: "g-swarm", branchId: "main", kind: "assistant" as const, threadId: "t-root" };
  const posted: unknown[] = [];
  const steered: unknown[] = [];
  const host: AssistantGovernanceHost = {
    domain: { rootGraphId: "g-swarm", branchId: "main" },
    endpoint,
    start: () => ({ orderId: "ord-1", revision: 1 }),
    view: () =>
      ({
        seq: 5,
        orders: [
          {
            id: "ord-1",
            domain: { rootGraphId: "g-swarm", branchId: "main" },
            issuer: "user",
            assignee: endpoint,
            objective: "完成集成验收",
            criteria: [{ id: "c1", text: "测试全绿" }],
            limits: { costMicros: 0, maxChildren: 4, maxDepth: 2, maxNodes: 8 },
            mode: "bounded",
            status: "running",
            attempt: 1,
            revision: 2,
          },
        ],
        goalsByOrder: {},
        stepsByOrder: {},
        pending: [],
        members: [],
        requests: [],
        balances: [],
        policies: {},
        previews: {},
        boardMessages: [
          { id: "bm-1", seq: 1, at: 1000, from: { kind: "commander", id: "C-01", label: "C-01" }, mentions: ["all"], kind: "update", body: "前端完成" },
        ],
        delegationAuditByOrder: {
          "ord-1": { effectiveModel: "gpt-5.4" },
          "ord-other-thread": { effectiveModel: "should-be-filtered" },
        },
      }) as never,
    postBoardMessage: (input) => {
      posted.push(input);
      return { message: { id: "bm-2", seq: 2, body: input.body }, wokenOrderIds: ["ord-child-1"], seq: 2 };
    },
    steerOrder: (input) => {
      steered.push(input);
      return { orderId: input.orderId, delivered: "live", queuedCount: 0, at: 2000 };
    },
    dispatch: async () => ({ claimed: 0, handled: 0 }),
    reviewRoot: () => ({ ok: true, orderId: "ord-1", revision: 3, outcome: "accepted" }) as never,
    authorizeStart: () => undefined,
  };

  assert.equal(ASSISTANT_GOVERNANCE_TOOL_NAMES.length, 11);
  assert.ok(ASSISTANT_GOVERNANCE_SWARM_TOOL_NAMES.includes("governance_dispatch_batch"));
  assert.ok(ASSISTANT_GOVERNANCE_SWARM_TOOL_NAMES.includes("governance_board_post"));
  assert.ok(ASSISTANT_GOVERNANCE_SWARM_TOOL_NAMES.includes("governance_steer"));

  const govTools = buildAssistantGovernanceTools({ host, threadId: "t-root", turnId: "turn-1" });
  assertAssistantGovernanceAllowlist(
    govTools.map((t) => t.name),
    govTools.map((t) => t.name),
  );

  // 1. governance_view 投影 boardMessages 与按可见订单裁剪的 delegationAuditByOrder
  const viewTool = govTools.find((t) => t.name === "governance_view")!;
  const viewRes = parseResult((await viewTool.execute("v1", {}, undefined, undefined, {} as never)) as never);
  assert.equal(viewRes.isError, false);
  assert.equal(Array.isArray(viewRes.json?.boardMessages), true);
  assert.equal((viewRes.json?.boardMessages as unknown[]).length, 1);
  const audit = viewRes.json?.delegationAuditByOrder as Record<string, unknown>;
  assert.ok(audit["ord-1"]);
  assert.equal(audit["ord-other-thread"], undefined, "非本会话可见订单的审计不得泄露");

  // 直接校验 scopeGovernanceView
  const scoped = scopeGovernanceView(await host.view(), endpoint);
  assert.equal(scoped.boardMessages?.length, 1);

  // 2. governance_board_post 正常发帖 + 拒绝伪造身份字段
  const boardTool = govTools.find((t) => t.name === "governance_board_post")!;
  const okPost = parseResult(
    (await boardTool.execute(
      "b1",
      { body: "@C-01 请优先补齐回归用例", kind: "steer", mentions: ["C-01"] },
      undefined,
      undefined,
      {} as never,
    )) as never,
  );
  assert.equal(okPost.isError, false);
  assert.equal(posted.length, 1);

  const spoofPost = parseResult(
    (await boardTool.execute(
      "b2",
      { body: "伪造身份", from: { kind: "user", id: "root" } },
      undefined,
      undefined,
      {} as never,
    )) as never,
  );
  assert.equal(spoofPost.isError, true, "governance_board_post 必须拒绝伪造 from 身份字段");

  // 3. governance_steer 正常纠偏
  const steerTool = govTools.find((t) => t.name === "governance_steer")!;
  const okSteer = parseResult(
    (await steerTool.execute("s1", { orderId: "ord-child-1", message: "停止改 CSS，专注修单测" }, undefined, undefined, {} as never)) as never,
  );
  assert.equal(okSteer.isError, false);
  assert.equal(steered.length, 1);
});

test("系统提示渐进披露与工具摘要覆盖全部新增能力", () => {
  const prompt = renderAssistantSystemPrompt({
    graphId: "g-1",
    history: [],
    toolNames: [
      ...ASSISTANT_TOOL_NAMES,
      "manage_triggers",
      "inspect_environment",
      "inspect_terminals",
      "collab_table_list",
      "app_specialist_list",
      "governance_board_post",
      "governance_steer",
    ],
  });
  assert.match(prompt, /18 类一等节点/);
  assert.match(prompt, /manage_triggers/);
  assert.match(prompt, /inspect_environment/);
  assert.match(prompt, /inspect_terminals/);
  assert.match(prompt, /collab_table_list/);
  assert.match(prompt, /app_specialist_list/);
  assert.match(prompt, /governance_board_post/);
  assert.match(prompt, /governance_steer/);

  assert.match(summarizeToolResult("manage_workbench_assets", { action: "list_branches", branches: [{}, {}] }), /2 个分支/);
  assert.match(summarizeToolResult("manage_workbench_assets", { action: "restore_version", targetVersion: 3 }), /v3/);
  assert.match(summarizeToolResult("manage_triggers", { action: "list", items: [{}, {}, {}] }), /3 项/);
  assert.match(summarizeToolResult("inspect_environment", { scope: "all" }), /环境与能力检测/);
  assert.match(summarizeToolResult("inspect_terminals", { action: "list", sessions: [{}] }), /1 个/);
  assert.match(summarizeToolResult("collab_table_create", { ok: true }), /新建协同数据表/);
  assert.match(summarizeToolResult("governance_board_post", { result: { wokenOrderIds: ["o1", "o2"] } }), /唤醒 2 个指挥官/);
  assert.match(summarizeToolResult("governance_steer", { result: { delivered: "live" } }), /实时注入/);
});
