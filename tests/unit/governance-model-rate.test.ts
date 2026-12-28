/**
 * P0-b 回归：治理回合的模型费率/节点解析只读当前 actor 自己的节点配置。
 * 编辑中的非法中间态（本批未连线的 judge）不得让所有指挥官回合预算暂停。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  compiledNodeForTurn,
  quoteOfResolved,
  resolveNodeConfigForTurn,
  type ModelResolverPort,
} from "../../apps/daemon/src/governance/model-rate.ts";
import type { GraphTopologyDef, NodeConfig } from "@calcite/contract";

const commanderConfig = {
  label: "前端负责人",
  model: "m1",
  provider: "p1",
  authority: { role: "commander" as const, commanderId: "C-01", level: 1 },
} satisfies Partial<NodeConfig> as NodeConfig;

/** 故意构造 E08 非法图：judge 没有入边，整图严格 compile 会失败。 */
const invalidTopology: GraphTopologyDef = {
  schemaVersion: 2,
  id: "g",
  name: "g",
  version: 1,
  profileTags: [],
  maxLoopCount: 3,
  blackboard: {},
  edges: {},
  nodes: {
    C: {
      uid: "C", primitive: "worker", prefabId: "builtin:commander",
      lifecycle: "active", execMode: "active", overrides: {},
    },
    j: {
      uid: "j", primitive: "judge", prefabId: "builtin:inspector",
      lifecycle: "active", execMode: "active", overrides: {},
    },
  },
};

const prefabs = {
  resolveInstance(instance: { uid: string }): NodeConfig {
    if (instance.uid === "C") return commanderConfig;
    if (instance.uid === "j") return { label: "验收官" } as NodeConfig;
    throw new Error(`unknown node ${instance.uid}`);
  },
};

test("P0-b：非法中间态仍能解析指挥官自己的模型费率", () => {
  const resolution = resolveNodeConfigForTurn(invalidTopology, "C", prefabs);
  assert.equal(resolution.ok, true);
  if (!resolution.ok) return;
  assert.equal(resolution.config.authority?.role, "commander");

  const calls: Array<{ config: unknown; role: string | undefined }> = [];
  const modelService: ModelResolverPort = {
    resolveModelForNode(config, role) {
      calls.push({ config, role });
      return { ok: true, model: { cost: { input: 2, output: 3 }, maxTokens: 9_999 } };
    },
  };
  const resolved = modelService.resolveModelForNode(resolution.config, "node");
  assert.equal(resolved.ok, true);
  if (!resolved.ok) return;
  const quote = quoteOfResolved(resolved);
  assert.deepEqual(quote.rates, { input: 2, output: 3 });
  assert.equal(quote.maxOutputTokens, 9_999);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.role, "node");
  assert.equal((calls[0]!.config as NodeConfig).model, "m1", "必须传入 actor 自己的合成配置");
});

test("P0-b：非法中间态仍能构造指挥官修复回合的最小执行节点", () => {
  const resolution = compiledNodeForTurn(invalidTopology, "C", prefabs);
  assert.equal(resolution.ok, true);
  if (!resolution.ok) return;
  const node = resolution.node;
  assert.equal(node.uid, "C");
  assert.equal(node.config.authority?.role, "commander");
  assert.match(node.configHash, /^[0-9a-f]{64}$/);
  assert.deepEqual(node.incoming, [], "最小计划不依赖整图入边");
  assert.deepEqual(node.outgoing, []);
  assert.deepEqual(node.barrierIncoming, []);
});

test("P0-b：节点不存在或未激活时给出可定位原因，不抛整图编译错误", () => {
  const missing = resolveNodeConfigForTurn(invalidTopology, "nope", prefabs);
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.match(missing.reason, /不在当前工作图/);

  const archived: GraphTopologyDef = structuredClone(invalidTopology);
  archived.nodes.C!.lifecycle = "archived";
  const inactive = resolveNodeConfigForTurn(archived, "C", prefabs);
  assert.equal(inactive.ok, false);
  if (!inactive.ok) assert.match(inactive.reason, /未激活/);
});
