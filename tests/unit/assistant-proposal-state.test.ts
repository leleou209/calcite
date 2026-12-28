/**
 * 提案采纳状态持久化回归（2026-12-07 实机：刷新后看不出是否已采纳，误点「一键应用」必 409）。
 *
 * 覆盖：
 * 1) AssistantStore.markProposalApplied 落盘 / 重读 / 幂等 / 清除；
 * 2) AssistantService.markProposalApplied 委托（无 LLM 依赖）；
 * 3) 撤销后清除标记。
 *
 * —— 小P
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AssistantService, AssistantStore, readAppliedOutcome, readAppliedVersion, type SessionRunner } from "@calcite/copilot";
import type { CopilotProposal } from "@calcite/contract";
import { PrefabRegistry } from "@calcite/prefab";
import { GraphPackageStore } from "@calcite/graph";

const PROPOSAL = {
  id: "prop-test-1",
  summary: "测试提案",
  ops: [{ op: "update_graph_meta", patch: {} }],
  diagnostics: [],
} as unknown as CopilotProposal;

function seedThread(store: AssistantStore): { graphId: string; threadId: string } {
  const graphId = "g1";
  const thread = store.createThread(graphId, "提案采纳测试");
  store.appendMessage(graphId, thread.threadId, {
    id: "m-1-a",
    role: "assistant",
    content: "已出提案",
    createdAt: Date.now(),
    proposal: PROPOSAL,
  });
  return { graphId, threadId: thread.threadId };
}

test("AssistantStore.markProposalApplied：落盘、重读、幂等、撤销清除", () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-proposal-"));
  try {
    const store = new AssistantStore(ws);
    const { graphId, threadId } = seedThread(store);

    const first = store.markProposalApplied(graphId, threadId, {
      proposalId: "prop-test-1",
      version: 6,
      fromVersion: 5,
      at: 1000,
    });
    assert.deepEqual(first, { ok: true, changed: true });

    // 重新实例化 → 从 messages.jsonl 读回，证明不是内存态。
    const reread = new AssistantStore(ws).getThread(graphId, threadId)!;
    const msg = reread.messages.find((m) => m.proposal?.id === "prop-test-1")!;
    assert.deepEqual(msg.proposalApplied, { version: 6, fromVersion: 5, at: 1000 });

    // 幂等：同版本重复标记不重写。
    const again = store.markProposalApplied(graphId, threadId, { proposalId: "prop-test-1", version: 6, fromVersion: 5 });
    assert.deepEqual(again, { ok: true, changed: false });

    // 撤销：version 缺省 => 清除标记。
    const cleared = store.markProposalApplied(graphId, threadId, { proposalId: "prop-test-1" });
    assert.deepEqual(cleared, { ok: true, changed: true });
    const afterUndo = new AssistantStore(ws).getThread(graphId, threadId)!;
    assert.equal(afterUndo.messages[0]!.proposalApplied, undefined);

    // 不存在的提案 id：安全空操作。
    assert.deepEqual(
      store.markProposalApplied(graphId, threadId, { proposalId: "prop-missing", version: 2 }),
      { ok: true, changed: false },
    );
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("AssistantService.markProposalApplied：委托落盘（无模型/无 LLM 依赖）", () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-proposal-svc-"));
  try {
    const store = new AssistantStore(ws);
    const { graphId, threadId } = seedThread(store);
    const runner: SessionRunner = {
      async createSession() {
        throw new Error("本测试不应创建会话");
      },
    };
    const service = new AssistantService({
      workspaceDir: ws,
      store: new GraphPackageStore(ws),
      prefabs: new PrefabRegistry({ workspaceDir: ws }),
      sessionRunner: runner,
    });
    const res = service.markProposalApplied(graphId, threadId, {
      proposalId: "prop-test-1",
      version: 3,
      fromVersion: 2,
    });
    assert.deepEqual(res, { ok: true, changed: true });
    const detail = service.getThread(graphId, threadId)!;
    assert.equal(detail.messages[0]!.proposalApplied?.version, 3);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("readAppliedVersion：只认 apply_proposal 成功结果里的版本号", () => {
  const wrap = (payload: unknown): { content: { type: "text"; text: string }[]; details: {} } => ({
    content: [{ type: "text", text: JSON.stringify(payload) }],
    details: {},
  });
  assert.equal(readAppliedVersion("apply_proposal", wrap({ ok: true, version: 7 })), 7);
  assert.equal(readAppliedVersion("apply_proposal", wrap({ ok: true, version: 7 }), true), undefined, "失败不标记");
  assert.equal(readAppliedVersion("submit_proposal", wrap({ ok: true, version: 7 })), undefined, "非 apply 工具不标记");
  assert.equal(readAppliedVersion("apply_proposal", wrap({ ok: true })), undefined, "缺 version 不标记");
  assert.equal(readAppliedVersion("apply_proposal", { content: [{ type: "text", text: "已落盘 v5" }], details: {} }), undefined);
});

test("readAppliedOutcome：小变化标记 minor=true（版本号不变）", () => {
  const wrap = (payload: unknown): { content: { type: "text"; text: string }[]; details: {} } => ({
    content: [{ type: "text", text: JSON.stringify(payload) }],
    details: {},
  });
  assert.deepEqual(readAppliedOutcome("apply_proposal", wrap({ ok: true, version: 6, minor: true })), {
    version: 6,
    minor: true,
  });
  assert.deepEqual(readAppliedOutcome("apply_proposal", wrap({ ok: true, version: 7 })), {
    version: 7,
    minor: false,
  });
  assert.equal(readAppliedVersion("apply_proposal", wrap({ ok: true, version: 6, minor: true })), 6);
  assert.equal(readAppliedOutcome("apply_proposal", wrap({ ok: true, version: 6 }), true), undefined);
});
