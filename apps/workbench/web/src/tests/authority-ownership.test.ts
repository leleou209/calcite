import { test } from "node:test";
import assert from "node:assert/strict";
import type { AuthorityConfig } from "../types.ts";
import {
  assistantPlacementError,
  canCreateChip,
  canCreateSharedNode,
  canCommandStructure,
  canWriteSharedNode,
  commanderAncestry,
  resolveAuthorityRelation,
  sharedNodeOwner,
} from "../lib/authority-ownership.ts";

function commander(id: string, parent?: string, level = 1): AuthorityConfig {
  return {
    role: "commander",
    commanderId: id,
    level,
    ...(parent ? { parentCommanderId: parent } : {}),
  };
}

test("连线方向不决定权属语义：关系由 authority 元数据计算", () => {
  const ai: AuthorityConfig = { role: "assistant" };
  const c1 = commander("C-01");
  const child = commander("C-01-01", "C-01", 2);
  const sibling = commander("C-01-02", "C-01", 2);
  const other = commander("C-02");
  const worker: AuthorityConfig = { role: "worker" };
  assert.equal(resolveAuthorityRelation(ai, c1), "监督");
  assert.equal(resolveAuthorityRelation(c1, ai), "汇报");
  assert.equal(resolveAuthorityRelation(c1, child), "管辖");
  assert.equal(resolveAuthorityRelation(child, c1), "服从");
  assert.equal(resolveAuthorityRelation(child, sibling), "协作");
  assert.equal(resolveAuthorityRelation(c1, worker), "任务");
  assert.equal(resolveAuthorityRelation(ai, worker), "调度");
  assert.equal(resolveAuthorityRelation(worker, worker), "关联");
  assert.equal(resolveAuthorityRelation(other, worker), "任务");
});

test("共享节点 owner 必须是所有共享者的共同上级（LCA）", () => {
  const slots = [
    { commanderId: "C-01", level: 1 },
    { commanderId: "C-01-01", parentCommanderId: "C-01", level: 2 },
    { commanderId: "C-01-02", parentCommanderId: "C-01", level: 2 },
    { commanderId: "C-01-01-01", parentCommanderId: "C-01-01", level: 3 },
    { commanderId: "C-02", level: 1 },
  ];
  assert.equal(sharedNodeOwner(["C-01-01", "C-01-02"], slots), "C-01");
  assert.equal(sharedNodeOwner(["C-01-01", "C-01-01-01"], slots), "C-01-01");
  assert.equal(sharedNodeOwner(["C-01-01", "C-02"], slots), undefined);
  assert.equal(sharedNodeOwner(["C-01-01"], slots), "C-01-01");
  assert.deepEqual(commanderAncestry("C-01-01-01", slots), ["C-01-01-01", "C-01-01", "C-01"]);
});

test("AI 助手整条产线独一且不能成为子流程成员", () => {
  assert.equal(assistantPlacementError({ hasActiveAssistant: false, inChamber: false }), undefined);
  assert.match(
    assistantPlacementError({ hasActiveAssistant: true, inChamber: false }) ?? "",
    /整条产线独一存在/,
  );
  assert.match(
    assistantPlacementError({ hasActiveAssistant: false, inChamber: true }) ?? "",
    /不能成为子流程成员/,
  );
});
test("只有 AI 助手能主动创建子流程/共享节点，共享节点只有 owner 可写", () => {
  assert.equal(canCreateChip("assistant"), true);
  assert.equal(canCreateChip("commander"), false);
  assert.equal(canCreateChip("worker"), false);
  assert.equal(canCreateSharedNode("assistant"), true);
  assert.equal(canCreateSharedNode("commander"), false);

  assert.equal(canWriteSharedNode("commander", "C-01", "C-01"), true);
  assert.equal(canWriteSharedNode("commander", "C-01-01", "C-01"), false, "共享者只能读/引用");
  assert.equal(canWriteSharedNode("assistant", undefined, "C-01"), true, "AI 助手可在 owner 层维护共享节点");
  assert.equal(canWriteSharedNode("worker", "C-01", "C-01"), false);
  assert.equal(canWriteSharedNode("commander", "C-01", undefined), false, "无 owner 不允许写");
});

test("督工不属指挥体系：无结构指挥权，也不可创建子流程/共享节点", () => {
  assert.equal(canCommandStructure("assistant"), true);
  assert.equal(canCommandStructure("commander"), true);
  assert.equal(canCommandStructure("supervisor"), false);
  assert.equal(canCommandStructure("worker"), false);
  assert.equal(canCreateChip("supervisor"), false);
  assert.equal(canCreateSharedNode("supervisor"), false);
  assert.equal(canWriteSharedNode("supervisor", "C-01", "C-01"), false);
  assert.equal(resolveAuthorityRelation({ role: "supervisor" }, commander("C-01")), "汇报");
  assert.equal(resolveAuthorityRelation(commander("C-01"), { role: "supervisor" }), "任务");
  assert.equal(resolveAuthorityRelation({ role: "supervisor" }, { role: "worker" }), "任务");
  assert.equal(resolveAuthorityRelation({ role: "worker" }, { role: "supervisor" }), "汇报");
});