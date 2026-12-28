/**
 * Phase 5 P1-1 回归：A24 需求变更双根
 * - 同一 thread 已有活跃根任务时，对话回合助手可见 active root；
 * - 再次 governance_start 不得静默创建第二个根任务，返回可操作指引（revise/supersede/stop）；
 * - governance_revise_root 追加需求与新验收标准到原根任务（append-only，保留旧标准与成果）；
 * - governance_start(supersedeRoot) / governance_stop_root 显式停止/取代旧根，旧根不再活跃且历史保留。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCalciteDaemon } from "@calcite/daemon";
import { GraphPackageStore } from "@calcite/graph";
import { buildAssistantGovernanceTools } from "@calcite/copilot";
import type { Governance as G, GraphTopologyDef } from "@calcite/contract";

const domain = { rootGraphId: "root-coord", branchId: "main" };
const criteria: G.Order["criteria"] = [{ id: "c1", text: "基础交付" }];

function seedGraph(ws: string): void {
  const graph: GraphTopologyDef = {
    schemaVersion: 2, id: domain.rootGraphId, name: "root-coord", version: 1, profileTags: [],
    maxLoopCount: 3, blackboard: {}, edges: {}, nodes: {
      A: { uid: "A", primitive: "worker", prefabId: "builtin:commander", lifecycle: "active",
        execMode: "active", overrides: { authority: { role: "commander", commanderId: "A", level: 1 } } },
      w: { uid: "w", primitive: "worker", prefabId: "builtin:reader", lifecycle: "active",
        execMode: "active", overrides: { label: "w", authority: { role: "worker", ownerCommanderId: "A" },
          tools: [], toolMode: "none", snapshotBeforeRun: false } },
    },
  };
  new GraphPackageStore(ws).commitVersion(graph, { timestamp: 1 });
}

type ToolResult = { content: Array<{ type: string; text?: string }> };
function textOf(result: ToolResult): string {
  return result.content.map(part => part.text ?? "").join("");
}
async function callRaw(tools: ReadonlyArray<{ name?: string; execute?: unknown }>, name: string, callId: string,
  args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const tool = tools.find(item => item.name === name) as {
    execute: (id: string, args: Record<string, unknown>, signal: undefined, onUpdate: undefined, ctx: unknown) =>
      Promise<ToolResult>;
  } | undefined;
  assert.ok(tool, `缺少工具 ${name}`);
  const text = textOf(await tool.execute(callId, args, undefined, undefined, {}));
  return JSON.parse(text) as Record<string, unknown>;
}

test("A24 双根防护：活跃根任务先修订/显式取代/停止，禁止静默并行新根", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-root-coord-"));
  seedGraph(ws);
  const daemon = await createCalciteDaemon({
    workspaceDir: ws, agentDir: join(ws, "agent"), port: 0, modelService: null, governancePump: false,
    executorFactory: {
      async create(node) {
        return { nodeUid: node.uid, async execute() { return { content: `ok-${node.uid}` }; },
          refresh() {}, async reset() {}, dispose() {} };
      },
    },
  });
  try {
    const team = await daemon.teams.forDomain(domain);
    const threadId = "thread-a24";
    const host = daemon.governance.assistantHost(threadId, domain);
    const tools = (turn: string) => buildAssistantGovernanceTools({
      host, threadId, turnId: turn, now: () => Date.now(),
    }) as unknown as Array<{ name?: string; execute?: unknown }>;
    const policy: Omit<G.Policy, "revision"> = {
      allowedPrefabIds: ["builtin:commander", "builtin:reader"], allowCreation: true,
      allowDelegation: true, humanFinalReview: false,
    };
    const base = {
      objective: "原需求", criteria, mode: "bounded" as const, policy,
    };

    const first = await callRaw(tools("chat-1"), "governance_start", "start-1", base);
    assert.equal(first.ok, true, JSON.stringify(first));
    const rootId = String(first.orderId);
    const activeRoots = await host.listActiveRoots!();
    assert.equal((Array.isArray(activeRoots) ? activeRoots.length : 0), 1,
      "对话回合必须能看到当前活跃根任务");
    assert.equal((Array.isArray(activeRoots) ? activeRoots[0]?.orderId : undefined), rootId);

    // 需求变更再次开单：不得静默创建第二个根任务，返回活跃根与可操作路径。
    const duplicate = await callRaw(tools("chat-2"), "governance_start", "start-2", {
      ...base, objective: "新增批量导入需求",
    });
    assert.equal(duplicate.ok, false);
    assert.equal(duplicate.code, "active_root_exists");
    assert.match(String(duplicate.error), /governance_revise_root|supersedeRoot/);
    assert.ok(Array.isArray(duplicate.activeRoots) &&
      (duplicate.activeRoots as Array<{ orderId?: string }>).some(root => root.orderId === rootId));
    const rootsAfterDuplicate = [...team.snapshot().orders.values()].filter(w => !w.order.parent);
    assert.equal(rootsAfterDuplicate.length, 1, "禁止静默并行开第二个根任务");

    // 在原 root 上追加新需求与新标准：append-only，不覆盖旧标准/目标。
    const beforeAmend = team.snapshot().orders.get(rootId)!.order;
    const revised = await callRaw(tools("chat-3"), "governance_revise_root", "revise-1", {
      orderId: rootId,
      expectedRevision: beforeAmend.revision,
      requirement: "新增批量导入需求",
      criteria: [{ id: "c2", text: "支持批量导入" }],
    });
    assert.equal(revised.ok, true, JSON.stringify(revised));
    const afterAmend = team.snapshot().orders.get(rootId)!.order;
    assert.equal(afterAmend.objective, beforeAmend.objective, "追加需求不得覆盖原目标");
    assert.deepEqual(afterAmend.criteria.slice(0, beforeAmend.criteria.length), beforeAmend.criteria,
      "既有验收标准必须保留");
    assert.deepEqual(afterAmend.criteria.map(item => item.id), ["c1", "c2"]);
    assert.ok(afterAmend.requirements?.some(item => item.text.includes("批量导入")),
      "新需求必须记录在活跃根任务上");
    assert.equal([...team.snapshot().orders.values()].filter(w => !w.order.parent).length, 1);

    // 显式 supersede 取代旧根：旧根停止且历史保留，新根唯一活跃。
    const superseded = await callRaw(tools("chat-4"), "governance_start", "start-3", {
      ...base,
      objective: "替换后的新需求",
      criteria: [...criteria, { id: "c3", text: "新目标" }],
      supersedeRoot: { orderId: rootId, expectedRevision: afterAmend.revision, reason: "需求整体变更" },
    });
    assert.equal(superseded.ok, true, JSON.stringify(superseded));
    const newRootId = String(superseded.orderId);
    assert.notEqual(newRootId, rootId);
    const oldOrder = team.snapshot().orders.get(rootId)!.order;
    assert.ok(["cancelled", "superseded"].includes(oldOrder.status), "旧根不得继续运行");
    assert.ok(oldOrder.requirements?.some(item => item.text.includes("批量导入")), "旧根历史需求保留");
    const activeAfterSupersede = team.snapshot().orders;
    const activeNew = [...activeAfterSupersede.values()].filter(w =>
      !w.order.parent && !["accepted", "cancelled", "superseded"].includes(w.order.status));
    assert.deepEqual(activeNew.map(w => w.order.id), [newRootId]);

    // 显式停止新根，随后才允许无 supersede 再次开新单。
    const newRoot = team.snapshot().orders.get(newRootId)!.order;
    const stopped = await callRaw(tools("chat-5"), "governance_stop_root", "stop-1", {
      orderId: newRootId, expectedRevision: newRoot.revision, reason: "显式结束", action: "stop",
    });
    assert.equal(stopped.ok, true, JSON.stringify(stopped));
    assert.equal(team.snapshot().orders.get(newRootId)?.order.status, "cancelled");
    const next = await callRaw(tools("chat-6"), "governance_start", "start-4", {
      ...base, objective: "停止旧根后的新任务",
    });
    assert.equal(next.ok, true, JSON.stringify(next));
    assert.notEqual(String(next.orderId), newRootId);
  } finally {
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
  }
});
