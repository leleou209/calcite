import { test } from "node:test";
import assert from "node:assert/strict";
import type { NodeConfig, NodeInstance, Prefab } from "../types.ts";
import {
  HASHED_CONFIG_KEYS,
  NODE_CONFIG_SCHEMA,
  canonicalDeepEqual,
  computeConfigSaveOps,
  computeFieldInheritance,
  deepMergeConfigField,
  resolvePrefabDefaults,
} from "../lib/prefab-diff.ts";

function prefab(id: string, defaults: Partial<NodeConfig>, extra: Partial<Prefab> = {}): Prefab {
  return {
    id,
    name: id,
    description: id,
    category: "agent",
    icon: "box",
    primitive: "worker",
    version: 1,
    defaults,
    builtin: false,
    ...extra,
  };
}

const PREFABS: Record<string, Prefab> = {
  "ws:base": prefab("ws:base", {
    persona: "base",
    tools: ["read"],
    retry: { maxAttempts: 1, backoffMs: 0, retryOn: [] },
    outputContract: { mode: "text" },
  }),
  "ws:mid": prefab("ws:mid", { model: "m1", tools: ["grep"] }, { extendsPrefabId: "ws:base" }),
  "ws:leaf": prefab("ws:leaf", { persona: "leaf" }, { extendsPrefabId: "ws:mid" }),
};

function node(uid: string, prefabId: string | undefined, overrides: Partial<NodeConfig> = {}): NodeInstance {
  return {
    uid,
    primitive: "worker",
    ...(prefabId ? { prefabId, syncedPrefabVersion: 1 } : {}),
    overrides,
    lifecycle: "active",
    execMode: "active",
  };
}

test("resolvePrefabDefaults：多级 Variant 根→叶合并", () => {
  const { defaults, chain } = resolvePrefabDefaults("ws:leaf", PREFABS);
  assert.deepEqual(chain.map((item) => item.id), ["ws:base", "ws:mid", "ws:leaf"]);
  assert.equal(defaults.persona, "leaf", "子 Variant 覆盖父级");
  assert.deepEqual(defaults.tools, ["grep"], "数组整值覆盖（不是 concat）");
  assert.equal(defaults.model, "m1");
  assert.deepEqual(defaults.retry, { maxAttempts: 1, backoffMs: 0, retryOn: [] });
  assert.equal(defaults.outputContract?.mode, "text");
});

test("resolvePrefabDefaults：悬空父级与继承环安全终止（≤16 层）", () => {
  assert.deepEqual(resolvePrefabDefaults("ws:missing", PREFABS), { defaults: {}, chain: [] });
  const cyclic: Record<string, Prefab> = {
    "ws:a": prefab("ws:a", { model: "a" }, { extendsPrefabId: "ws:b" }),
    "ws:b": prefab("ws:b", { provider: "b" }, { extendsPrefabId: "ws:a" }),
  };
  const { chain } = resolvePrefabDefaults("ws:a", cyclic);
  assert.ok(chain.length <= 2, "环必须被 visited 截断");
  assert.ok(chain.length > 0);
});

test("HASHED_CONFIG_KEYS 与后端白名单一致（46 键含 exposedControls / socketizedParams 与 blackboardWrites）", () => {
  assert.equal(HASHED_CONFIG_KEYS.size, 46);
  for (const key of [
    "persona",
    "model",
    "provider",
    "thinkingLevel",
    "maxTokens",
    "toolMode",
    "tools",
    "references",
    "cabinetMounts",
    "outputContract",
    "joinPolicy",
    "blackboardReads",
    "blackboardWrites",
    "source",
    "trigger",
    "sink",
    "script",
    "gate",
    "subgraph",
    "nodeClass",
    "mediaGen",
    "bundleOps",
    "knowledge",
    "collection",
    "sharedNode",
    "verifier",
    "wiring",
    "fanout",
    "mountGrants",
    "ports",
    "mcpServers",
    "cliToolKits",
    "knowledgeAccess",
    "specCarrierPath",
    "exposedControls",
    "paramValues",
    "socketizedParams",
    "toolPromptOverrides",
    "browser",
    "desktop",
    "authority",
    "assistantProxy",
    "appSpecialist",
    "decisionGate",
    "attentionJoin",
    "commander",
  ]) {
    assert.ok(HASHED_CONFIG_KEYS.has(key), `${key} 应参与标脏`);
  }
  for (const key of ["label", "workspaceIsolation", "snapshotBeforeRun", "retry", "session"]) {
    assert.ok(!HASHED_CONFIG_KEYS.has(key), `${key} 不应参与标脏`);
  }
});

test("NODE_CONFIG_SCHEMA：26 字段 / 4 组 / ⚡ 标记正确", () => {
  assert.equal(NODE_CONFIG_SCHEMA.length, 26);
  const groups = new Map<number, number>();
  for (const field of NODE_CONFIG_SCHEMA) groups.set(field.group, (groups.get(field.group) ?? 0) + 1);
  assert.deepEqual([...groups.entries()].sort(), [
    [1, 4],
    [2, 5],
    [3, 8],
    [4, 9],
  ]);
  const byPath = Object.fromEntries(NODE_CONFIG_SCHEMA.map((field) => [field.path, field]));
  assert.equal(byPath.persona!.hashed, true);
  assert.equal(byPath.blackboardWrites!.hashed, true);
  assert.equal(byPath.label!.hashed, false);
  assert.equal(byPath.model!.emptyUnset, true);
  assert.equal(byPath.execMode!.clearSemantics, "exec_op");
  assert.equal(byPath["retry.maxAttempts"]!.hashed, false);
});

test("computeFieldInheritance：默认值来源与 override 状态", () => {
  const target = node("n", "ws:leaf", { model: "custom", persona: "x" });
  const inheritance = computeFieldInheritance(target, PREFABS);
  assert.equal(inheritance.persona!.effectiveValue, "x");
  assert.equal(inheritance.persona!.overridden, true);
  assert.equal(inheritance.persona!.inheritedFromPrefabId, "ws:leaf");
  assert.equal(inheritance.model!.effectiveValue, "custom");
  assert.equal(inheritance.model!.inheritedFromPrefabId, "ws:mid");
  assert.deepEqual(inheritance.tools!.effectiveValue, ["grep"]);
  assert.equal(inheritance.tools!.overridden, false);
  assert.equal(inheritance.tools!.hashed, true);
  assert.equal(inheritance.label!.inheritedFromPrefabId, undefined);
});

test("computeConfigSaveOps：空 model/provider 走 unsetFields 而非写空串", () => {
  const target = node("n", "ws:leaf", { model: "custom" });
  const { defaults } = resolvePrefabDefaults("ws:leaf", PREFABS);
  const ops = computeConfigSaveOps({ ...defaults, ...target.overrides, model: "" }, target, defaults);
  assert.deepEqual(ops.unsetFields, ["model"]);
  assert.equal("model" in ops.patch, false);

  const noOverride = node("n2", "ws:leaf");
  const providerOps = computeConfigSaveOps({ ...defaults, provider: "" }, noOverride, defaults);
  assert.deepEqual(providerOps.unsetFields, []);
  assert.deepEqual(providerOps.patch, {});
});

test("computeConfigSaveOps：改回与预制件相同值自动 unsetFields（清蓝条）", () => {
  const target = node("n", "ws:leaf", { model: "custom", tools: ["grep", "write"] });
  const { defaults } = resolvePrefabDefaults("ws:leaf", PREFABS);
  const ops = computeConfigSaveOps({ ...defaults, model: "m1", tools: ["grep"] }, target, defaults);
  assert.deepEqual(ops.unsetFields.sort(), ["model", "tools"]);
  assert.deepEqual(ops.patch, {});
});

test("computeConfigSaveOps：真实变化写入 patch，未变化零操作", () => {
  const target = node("n", "ws:leaf", {});
  const { defaults } = resolvePrefabDefaults("ws:leaf", PREFABS);
  const changed = computeConfigSaveOps({ ...defaults, persona: "新提示词" }, target, defaults);
  assert.equal(changed.patch.persona, "新提示词");
  assert.deepEqual(changed.unsetFields, []);

  const unchanged = computeConfigSaveOps({ ...defaults }, target, defaults);
  assert.deepEqual(unchanged.patch, {});
  assert.deepEqual(unchanged.unsetFields, []);
});

test("deepMergeConfigField / canonicalDeepEqual：嵌套浅合并与键序无关", () => {
  const merged = deepMergeConfigField(
    { retry: { maxAttempts: 1, backoffMs: 0, retryOn: [] }, tools: ["read"] },
    { retry: { maxAttempts: 3 } },
  ) as Record<string, unknown>;
  assert.deepEqual(merged.retry, { maxAttempts: 3, backoffMs: 0, retryOn: [] });
  assert.deepEqual(merged.tools, ["read"]);
  assert.equal(canonicalDeepEqual({ a: 1, b: { c: 2, d: 3 } }, { b: { d: 3, c: 2 }, a: 1 }), true);
  assert.equal(canonicalDeepEqual({ a: 1 }, { a: 1, b: undefined }), true);
  assert.equal(canonicalDeepEqual([1, 2], [2, 1]), false);
});
