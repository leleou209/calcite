import { test } from "node:test";
import assert from "node:assert/strict";
import type { AuthorityConfig, NodeInstance, Prefab, Topology } from "../types.ts";
import {
  collectCommanderSlots,
  commanderAuthorityWithIdentity,
  commanderChainIssues,
  hasExplicitCommanderId,
  nextCommanderIdentity,
  resolveNodeAuthorityConfig,
} from "../lib/authority-registry.ts";

function commanderPrefab(): Prefab {
  return {
    id: "builtin:commander",
    name: "指挥官",
    primitive: "worker",
    defaults: {
      authority: {
        role: "commander",
        commanderId: "C-01",
        level: 1,
        color: "#7C3AED",
        supervision: "scope",
        skills: [{ skillId: "dev-loop-basic" }],
      },
    },
  } as unknown as Prefab;
}

function commanderNode(uid: string, id: string, level: number, parent?: string): NodeInstance {
  const authority: AuthorityConfig = {
    role: "commander",
    commanderId: id,
    level,
    color: level === 1 ? "#7C3AED" : "#0EA5E9",
    supervision: "scope",
    skills: [],
  };
  if (parent) authority.parentCommanderId = parent;
  return {
    uid,
    prefabId: "builtin:commander",
    primitive: "worker",
    lifecycle: "active",
    execMode: "active",
    overrides: { authority },
  };
}

function topology(nodes: NodeInstance[]): Topology {
  return {
    schemaVersion: 2,
    id: "g_authority",
    name: "authority",
    profileTags: [],
    version: 1,
    maxLoopCount: 5,
    blackboard: {},
    nodes: Object.fromEntries(nodes.map((node) => [node.uid, node])),
    edges: {},
  };
}

test("首个顶层指挥官自动编号 C-01，后续递增且颜色不重复", () => {
  const prefabs = new Map([["builtin:commander", commanderPrefab()]]);
  const first = nextCommanderIdentity(topology([]), prefabs);
  assert.equal(first.commanderId, "C-01");
  assert.equal(first.level, 1);
  assert.equal(first.parentCommanderId, undefined);

  const second = nextCommanderIdentity(topology([commanderNode("c1", "C-01", 1)]), prefabs);
  assert.equal(second.commanderId, "C-02");
  assert.notEqual(second.color, "#7C3AED");
});

test("从父指挥官创生自动得到 C-01-01 且层级 +1", () => {
  const prefabs = new Map([["builtin:commander", commanderPrefab()]]);
  const child = nextCommanderIdentity(topology([commanderNode("c1", "C-01", 1)]), prefabs, "C-01");
  assert.equal(child.commanderId, "C-01-01");
  assert.equal(child.level, 2);
  assert.equal(child.parentCommanderId, "C-01");

  const grandchild = nextCommanderIdentity(
    topology([
      commanderNode("c1", "C-01", 1),
      commanderNode("c2", "C-01-01", 2, "C-01"),
    ]),
    prefabs,
    "C-01-01",
  );
  assert.equal(grandchild.commanderId, "C-01-01-01");
  assert.equal(grandchild.level, 3);
  assert.equal(grandchild.parentCommanderId, "C-01-01");
});

test("已有兄弟编号时顺延，不覆盖现有子指挥官", () => {
  const prefabs = new Map([["builtin:commander", commanderPrefab()]]);
  const next = nextCommanderIdentity(
    topology([
      commanderNode("c1", "C-01", 1),
      commanderNode("c2", "C-01-01", 2, "C-01"),
    ]),
    prefabs,
    "C-01",
  );
  assert.equal(next.commanderId, "C-01-02");
});

test("自动编号保留 prefab 默认 skills，并可被显式 commanderId 阻断", () => {
  const defaults = commanderPrefab().defaults?.authority;
  const authority = commanderAuthorityWithIdentity(defaults, { commanderId: "C-99" }, {
    commanderId: "C-02",
    level: 1,
    color: "#0EA5E9",
  });
  assert.equal(authority.commanderId, "C-02");
  assert.deepEqual(authority.skills, [{ skillId: "dev-loop-basic" }]);
  assert.equal(hasExplicitCommanderId({ authority: { role: "commander", commanderId: "C-99" } }), true);
  assert.equal(hasExplicitCommanderId({ authority: { role: "commander" } }), false);
});

test("注册表能读出 prefab 默认 authority 与活动指挥官槽位", () => {
  const prefabs = new Map([["builtin:commander", commanderPrefab()]]);
  const node: NodeInstance = {
    uid: "c1",
    prefabId: "builtin:commander",
    primitive: "worker",
    lifecycle: "active",
    execMode: "active",
    overrides: {},
  };
  assert.equal(resolveNodeAuthorityConfig(node, prefabs)?.commanderId, "C-01");
  const slots = collectCommanderSlots(topology([node]), prefabs);
  assert.deepEqual(slots.map((slot) => slot.commanderId), ["C-01"]);
});

test("指挥链检查发现编号重复、父级缺失、层级不匹配与父子环", () => {
  const prefabs = new Map([["builtin:commander", commanderPrefab()]]);
  const duplicate = commanderChainIssues(
    topology([commanderNode("c1", "C-01", 1), commanderNode("c2", "C-01", 1)]),
    prefabs,
  );
  assert.ok(duplicate.some((issue) => issue.kind === "duplicate"));
  assert.ok(duplicate.filter((issue) => issue.kind === "duplicate").length === 2);

  const missing = commanderChainIssues(
    topology([commanderNode("c1", "C-01", 1), commanderNode("c2", "C-01-01", 2, "C-404")]),
    prefabs,
  );
  assert.ok(missing.some((issue) => issue.kind === "parent_missing"));

  const mismatch = commanderChainIssues(
    topology([commanderNode("c1", "C-01", 1), commanderNode("c2", "C-01-01", 5, "C-01")]),
    prefabs,
  );
  assert.ok(mismatch.some((issue) => issue.kind === "level_mismatch"));

  const cycle = commanderChainIssues(
    topology([
      commanderNode("c1", "C-01", 1, "C-01-01"),
      commanderNode("c2", "C-01-01", 2, "C-01"),
    ]),
    prefabs,
  );
  assert.ok(cycle.some((issue) => issue.kind === "cycle"));
});