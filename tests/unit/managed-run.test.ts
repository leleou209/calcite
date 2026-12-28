/** 受管运行计划校验：授权可写 worker 与只读快路径的能力边界回归。 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileGraphV2 } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import type { GraphTopologyDef, NodeInstanceDef, NodePrefabDef } from "@calcite/contract";
import { checkManagedPlan, type ManagedGrant } from "../../apps/daemon/src/governance/managed-run.ts";

function fixture() {
  const ws = mkdtempSync(join(tmpdir(), "calcite-managed-plan-"));
  const prefabs = new PrefabRegistry({ workspaceDir: ws });
  prefabs.loadAll();
  const graph: GraphTopologyDef = {
    schemaVersion: 2, id: "plan", name: "plan", version: 1, profileTags: [], maxLoopCount: 3,
    blackboard: {}, edges: {}, nodes: {
      A: { uid: "A", primitive: "worker", prefabId: "builtin:commander", lifecycle: "active",
        execMode: "active", overrides: { authority: { role: "commander", commanderId: "A", level: 1 } } },
      eng: { uid: "eng", primitive: "worker", prefabId: "builtin:engineer", lifecycle: "active",
        execMode: "active", overrides: { authority: { role: "worker", ownerCommanderId: "A" } } },
      reader: { uid: "reader", primitive: "worker", prefabId: "builtin:reader", lifecycle: "active",
        execMode: "active", overrides: { label: "reader", authority: { role: "worker", ownerCommanderId: "A" },
          tools: [], toolMode: "none", snapshotBeforeRun: false } },
    },
  };
  const plan = compileGraphV2(graph, prefabs);
  return { ws, prefabs, plan };
}

function request(nodeUid: string) {
  return {
    rootGraphId: "plan", branchId: "main", orderId: "o", attempt: 1, stepId: "s",
    actionId: "a", expected: { version: 1, minorSeq: 0, hash: "h", authorityHash: "a" },
    policyRevision: 1, chamberPath: [] as string[],
    target: { mode: "run_single_node" as const, nodeUid },
  };
}

function grant(extra: Partial<ManagedGrant> = {}): ManagedGrant {
  return {
    allowedUids: new Set(["eng", "reader"]),
    allowedPrefabIds: new Set(["builtin:engineer", "builtin:reader"]),
    goal: "check",
    ...extra,
  };
}

test("managed plan: 授权 engineer 返回 write，只读 worker 仍返回 read", () => {
  const f = fixture();
  try {
    assert.equal(checkManagedPlan(f.plan, request("eng"), grant(), f.prefabs), "write");
    assert.equal(checkManagedPlan(f.plan, request("reader"), grant(), f.prefabs), "read");
    // 只读快路径不要求预制件策略白名单（保持旧行为）。
    assert.equal(checkManagedPlan(f.plan, request("reader"),
      { allowedUids: new Set(["reader"]), goal: "check" }, f.prefabs), "read");
  } finally {
    rmSync(f.ws, { recursive: true, force: true });
  }
});

test("managed plan: 策略未允许 engineer 时拒绝可写运行", () => {
  const f = fixture();
  try {
    assert.throws(
      () => checkManagedPlan(f.plan, request("eng"),
        grant({ allowedPrefabIds: new Set(["builtin:reader"]) }), f.prefabs),
      /未授权/,
    );
    assert.throws(
      () => checkManagedPlan(f.plan, request("eng"), { allowedUids: new Set(["eng"]), goal: "check" }, f.prefabs),
      /未授权/,
    );

  } finally {
    rmSync(f.ws, { recursive: true, force: true });
  }
});

test("managed plan: 拒绝额外能力/未知工具/快照关闭/worktree/非 worker authority", () => {
  const f = fixture();
  const cases: Array<{ name: string; patch: (config: Record<string, unknown>) => void; pattern: RegExp }> = [
    { name: "mcpServers", patch: c => { c.mcpServers = ["srv"]; }, pattern: /未授权能力/ },
    { name: "browser", patch: c => { c.browser = { enabled: true }; }, pattern: /未授权能力/ },
    { name: "knowledgeAccess", patch: c => { c.knowledgeAccess = { vault: "readwrite" }; }, pattern: /未授权能力/ },
    { name: "unknown tool", patch: c => { c.tools = ["read", "write", "edit", "bash", "custom_tool"]; }, pattern: /未授权/ },
    { name: "forbidden tool", patch: c => { c.tools = ["read", "write", "edit", "bash", "vault_write"]; }, pattern: /未授权/ },
    { name: "spawn_agent", patch: c => { c.tools = ["read", "write", "edit", "bash", "spawn_agent"]; }, pattern: /未授权/ },
    { name: "snapshot off", patch: c => { c.snapshotBeforeRun = false; }, pattern: /未授权能力/ },
    { name: "worktree", patch: c => { c.workspaceIsolation = "worktree"; }, pattern: /未授权能力/ },
    { name: "commander authority", patch: c => { c.authority = { role: "commander", commanderId: "A", level: 1 }; }, pattern: /未授权能力/ },
    { name: "readwrite cabinet mount", patch: c => { c.cabinetMounts = ["cab-1"]; c.knowledgeAccess = { vault: "readwrite" }; }, pattern: /未授权能力/ },
    { name: "invalid cabinet mount id", patch: c => { c.cabinetMounts = ["../escape"]; }, pattern: /未授权能力/ },
    { name: "readwrite cabinet object", patch: c => { c.cabinetMounts = [{ id: "cab-1", mode: "readwrite" }]; }, pattern: /未授权能力/ },
  ];
  try {
    for (const item of cases) {
      const plan = structuredClone(f.plan);
      item.patch(plan.nodes.eng!.config as unknown as Record<string, unknown>);
      assert.throws(() => checkManagedPlan(plan, request("eng"), grant(), f.prefabs),
        item.pattern, `应拒绝 ${item.name}`);
    }
    // 预制件本身非可写（reader 覆盖为 readwrite）也必须拒绝。
    const plan = structuredClone(f.plan);
    const reader = plan.nodes.reader!.config as unknown as Record<string, unknown>;
    reader.toolMode = "readwrite";
    reader.tools = ["read", "write"];
    reader.snapshotBeforeRun = true;
    assert.throws(() => checkManagedPlan(plan, request("reader"), grant(), f.prefabs), /未授权/);
  } finally {
    rmSync(f.ws, { recursive: true, force: true });
  }
});

test("managed plan: 预制件默认能力夹带禁止能力时也拒绝", () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-managed-plan-prefab-"));
  try {
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    const bad = prefabs.save({
      id: "ws:bad-writer", name: "bad", description: "bad", category: "custom", icon: "box",
      primitive: "worker", version: 1, defaults: {
        label: "bad", persona: "", toolMode: "readwrite", tools: ["read", "write", "edit", "bash"],
        references: [], outputContract: { mode: "text" }, joinPolicy: "AND",
        retry: { maxAttempts: 1, backoffMs: 0, retryOn: [] },
        blackboardReads: [], blackboardWrites: [], workspaceIsolation: "shared", snapshotBeforeRun: true,
        mcpServers: ["srv"],
      },
    } as NodePrefabDef);
    const inst: NodeInstanceDef = {
      uid: "w", primitive: "worker", prefabId: bad.id, overrides: {}, lifecycle: "active", execMode: "active",
    };
    const plan = compileGraphV2({
      schemaVersion: 2, id: "bad", name: "bad", version: 1, profileTags: [], maxLoopCount: 3,
      blackboard: {}, edges: {}, nodes: { w: inst },
    }, prefabs);
    const req = { ...request("w"), rootGraphId: "bad" };
    assert.throws(
      () => checkManagedPlan(plan, req,
        { allowedUids: new Set(["w"]), allowedPrefabIds: new Set(["ws:bad-writer"]), goal: "check" }, prefabs),
      /未授权能力/,
    );
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("managed plan: 可写 worker 允许只读 cabinetMounts（对齐 organizeScope），仍拒绝可写 knowledgeAccess", () => {
  const f = fixture();
  try {
    // 默认 knowledgeAccess=undefined（organizeScope mountCabinet 产物）与显式 readonly/off 均放行。
    for (const knowledgeAccess of [undefined, { vault: "readonly" as const }, { vault: "off" as const }]) {
      const plan = structuredClone(f.plan);
      plan.nodes.eng!.config.cabinetMounts = ["cab-1", "cab-2"];
      plan.nodes.eng!.config.knowledgeAccess = knowledgeAccess;
      assert.equal(checkManagedPlan(plan, request("eng"), grant(), f.prefabs), "write");
    }
    // knowledgeLibrary=readwrite 也必须拒绝。
    const badKb = structuredClone(f.plan);
    badKb.nodes.eng!.config.cabinetMounts = ["cab-1"];
    badKb.nodes.eng!.config.knowledgeAccess = { vault: "readonly", knowledgeLibrary: "readwrite" };
    assert.throws(() => checkManagedPlan(badKb, request("eng"), grant(), f.prefabs), /未授权能力/);
  } finally {
    rmSync(f.ws, { recursive: true, force: true });
  }
});

test("managed plan: run_single_node 不误遍历上游 reverseAdj，run_to_node 仍校验上游", () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-managed-single-node-"));
  try {
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    const graph: GraphTopologyDef = {
      schemaVersion: 2, id: "chain", name: "chain", version: 1, profileTags: [], maxLoopCount: 3,
      blackboard: {},
      edges: {
        e1: { id: "e1", from: "gateUp", to: "workerDown", fromPort: "out", toPort: "in", kind: "required", enabled: true },
      },
      nodes: {
        A: { uid: "A", primitive: "worker", prefabId: "builtin:commander", lifecycle: "active", execMode: "active",
          overrides: { authority: { role: "commander", commanderId: "A", level: 1 } } },
        gateUp: { uid: "gateUp", primitive: "gate", prefabId: "builtin:gate-approve", lifecycle: "active", execMode: "active",
          overrides: { authority: { role: "worker", ownerCommanderId: "A" } } },
        workerDown: { uid: "workerDown", primitive: "worker", prefabId: "builtin:reader", lifecycle: "active", execMode: "active",
          overrides: { label: "down", authority: { role: "worker", ownerCommanderId: "A" }, tools: [], toolMode: "none", snapshotBeforeRun: false } },
      },
    };
    const plan = compileGraphV2(graph, prefabs);
    const baseReq = { ...request("workerDown"), rootGraphId: "chain" };
    const g = grant({ allowedUids: new Set(["gateUp", "workerDown"]) });
    // run_single_node 只跑目标单节点，不应因未执行的上游 gate 报错。
    assert.equal(checkManagedPlan(plan, { ...baseReq, target: { mode: "run_single_node", nodeUid: "workerDown" } }, g, prefabs), "read");
    // run_to_node 需要执行上游，仍必须拒绝上游 gate。
    assert.throws(
      () => checkManagedPlan(plan, { ...baseReq, target: { mode: "run_to_node", nodeUid: "workerDown" } }, g, prefabs),
      /未授权能力/,
    );
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("managed plan: 放行只读 judge / verifier / 有界测试与只读系统 script，严拒危险命令与人工门禁", () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-managed-verifiers-"));
  try {
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    const graph: GraphTopologyDef = {
      schemaVersion: 2, id: "verify", name: "verify", version: 1, profileTags: [], maxLoopCount: 3,
      blackboard: {},
      edges: {
        e1: { id: "e1", from: "eng", to: "testRun", fromPort: "required", toPort: "in", kind: "required", enabled: true },
        e2: { id: "e2", from: "testRun", to: "insp", fromPort: "out", toPort: "in", kind: "required", enabled: true },
        e3: { id: "e3", from: "eng", to: "router", fromPort: "required", toPort: "in", kind: "required", enabled: true },
        e4: { id: "e4", from: "eng", to: "picker", fromPort: "required", toPort: "cand_a", kind: "required", enabled: true },
      },
      nodes: {
        A: { uid: "A", primitive: "worker", prefabId: "builtin:commander", lifecycle: "active", execMode: "active",
          overrides: { authority: { role: "commander", commanderId: "A", level: 1 } } },
        eng: { uid: "eng", primitive: "worker", prefabId: "builtin:engineer", lifecycle: "active", execMode: "active",
          overrides: { authority: { role: "worker", ownerCommanderId: "A" } } },
        testRun: { uid: "testRun", primitive: "script", prefabId: "builtin:script-test", lifecycle: "active", execMode: "active",
          overrides: { authority: { role: "worker", ownerCommanderId: "A" }, script: { command: "pnpm typecheck", testFramework: "npm_test", timeoutMs: 120_000, cwd: "packages/contract" } } },
        insp: { uid: "insp", primitive: "judge", prefabId: "builtin:inspector", lifecycle: "active", execMode: "active",
          overrides: { authority: { role: "worker", ownerCommanderId: "A" } } },
        router: { uid: "router", primitive: "judge", prefabId: "builtin:router", lifecycle: "active", execMode: "active",
          overrides: { authority: { role: "worker", ownerCommanderId: "A" } } },
        ruleSys: { uid: "ruleSys", primitive: "script", prefabId: "builtin:sys-rule-router", lifecycle: "active", execMode: "active",
          overrides: { authority: { role: "worker", ownerCommanderId: "A" } } },
        aiVerifier: { uid: "aiVerifier", primitive: "worker", prefabId: "builtin:reader", lifecycle: "active", execMode: "active",
          overrides: { authority: { role: "worker", ownerCommanderId: "A" }, nodeClass: "verifier", verifier: { mode: "ai_verify" }, toolMode: "readonly", tools: ["read", "grep", "judge_decision"] } },
        picker: { uid: "picker", primitive: "judge", prefabId: "builtin:judge-compare", lifecycle: "active", execMode: "active",
          overrides: { authority: { role: "worker", ownerCommanderId: "A" } } },
        gateNode: { uid: "gateNode", primitive: "gate", prefabId: "builtin:gate-approve", lifecycle: "active", execMode: "active",
          overrides: { authority: { role: "worker", ownerCommanderId: "A" } } },
        shellNode: { uid: "shellNode", primitive: "script", prefabId: "builtin:terminal-shell", lifecycle: "active", execMode: "active",
          overrides: { authority: { role: "worker", ownerCommanderId: "A" } } },
        exportNode: { uid: "exportNode", primitive: "script", prefabId: "builtin:sys-file-export", lifecycle: "active", execMode: "active",
          overrides: { authority: { role: "worker", ownerCommanderId: "A" } } },
        httpNode: { uid: "httpNode", primitive: "script", prefabId: "builtin:sys-http-request", lifecycle: "active", execMode: "active",
          overrides: { authority: { role: "worker", ownerCommanderId: "A" } } },
        jsNode: { uid: "jsNode", primitive: "script", prefabId: "builtin:script-js", lifecycle: "active", execMode: "active",
          overrides: { authority: { role: "worker", ownerCommanderId: "A" } } },
        pyNode: { uid: "pyNode", primitive: "script", prefabId: "builtin:script-py", lifecycle: "active", execMode: "active",
          overrides: { authority: { role: "worker", ownerCommanderId: "A" } } },
      },
    };
    const plan = compileGraphV2(graph, prefabs);
    const allAllowed = new Set(Object.keys(graph.nodes).filter(id => id !== "A"));
    const g = grant({ allowedUids: allAllowed, allowedPrefabIds: new Set(["builtin:engineer"]) });
    const reqFor = (nodeUid: string, mode: "run_single_node" | "run_to_node" = "run_single_node") => ({
      ...request(nodeUid), rootGraphId: "verify", target: { mode, nodeUid },
    });

    // 合法只读自动化验收节点全部放行并返回 read；串联可写 eng 时 run_to_node 返回 write。
    assert.equal(checkManagedPlan(plan, reqFor("insp"), g, prefabs), "read");
    assert.equal(checkManagedPlan(plan, reqFor("router"), g, prefabs), "read");
    assert.equal(checkManagedPlan(plan, reqFor("testRun"), g, prefabs), "read");
    assert.equal(checkManagedPlan(plan, reqFor("ruleSys"), g, prefabs), "read");
    assert.equal(checkManagedPlan(plan, reqFor("aiVerifier"), g, prefabs), "read");
    assert.equal(checkManagedPlan(plan, reqFor("insp", "run_to_node"), g, prefabs), "write");

    // 节点不在 allowedUids 时仍拒绝。
    assert.throws(() => checkManagedPlan(plan, reqFor("insp"), grant({ allowedUids: new Set(["eng"]) }), prefabs), /直辖授权/);

    // 人工闸门、人工对比择优台、任意终端、文件写出、外网 HTTP、任意 JS/Python 脚本全部拒绝。
    for (const uid of ["picker", "gateNode", "shellNode", "exportNode", "httpNode", "jsNode", "pyNode"]) {
      assert.throws(() => checkManagedPlan(plan, reqFor(uid), g, prefabs), /未授权能力/, `应拒绝 ${uid}`);
    }

    // 危险命令 / 越界 cwd / 写提权 judge 全部拒绝。
    const badCommands = [
      "npm test && rm -rf .",
      "npm test; cat /etc/passwd",
      "npm test | sh",
      "npm test > leak.txt",
      "bash -c 'npm test'",
      "node -e 'process.exit(0)'",
      "python -c 'import os'",
      "pytest ../../outside",
      "eslint --fix src/",
      "tsc",
      "npx -y evil-runner",
    ];
    for (const command of badCommands) {
      const cloned = structuredClone(plan);
      cloned.nodes.testRun!.config.script!.command = command;
      assert.throws(() => checkManagedPlan(cloned, reqFor("testRun"), g, prefabs), /未授权能力/, `应拒绝危险命令: ${command}`);
    }
    for (const cwd of ["../outside", "/etc", "C:\\Windows", "~/secret"]) {
      const cloned = structuredClone(plan);
      cloned.nodes.testRun!.config.script!.cwd = cwd;
      assert.throws(() => checkManagedPlan(cloned, reqFor("testRun"), g, prefabs), /未授权能力/, `应拒绝越界 cwd: ${cwd}`);
    }
    const escalatedJudge = structuredClone(plan);
    escalatedJudge.nodes.insp!.config.toolMode = "readwrite";
    assert.throws(() => checkManagedPlan(escalatedJudge, reqFor("insp"), g, prefabs), /未授权能力/);
    const bashJudge = structuredClone(plan);
    bashJudge.nodes.insp!.config.tools = ["read", "bash"];
    assert.throws(() => checkManagedPlan(bashJudge, reqFor("insp"), g, prefabs), /未授权能力/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
