/**
 * U05 · 后端解体门禁测试（AG-05 / AG-06 + managed-run-port + fanout-policy）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_MANAGED_RUN_BUDGET,
  actionRunId,
  checkManagedPlan,
  lookupManagedRunRecord,
  parseManagedRunBudget,
  type ExecutionPlanV2,
} from "@calcite/contract";
import { evaluateFanoutPolicy } from "../../../packages/runtime/src/v2/fanout-policy.ts";
import {
  managedExecTarget,
  resolveManagedRunBudget,
} from "../../../apps/daemon/src/modules/runs/managed-run-bridge.ts";
import * as govManagedRun from "../../../apps/daemon/src/governance/managed-run.ts";

const ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const MAX_BACKEND_LINES = 1200;

function listTsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => join(dir, entry.name))
    .sort();
}

function findGovernanceImports(source: string): string[] {
  const hits: string[] = [];
  const importRe = /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']*governance\/[^"']*)["']/g;
  const dynamicRe = /\bimport\s*\(\s*["']([^"']*governance\/[^"']*)["']\s*\)/g;
  for (const m of source.matchAll(importRe)) hits.push(m[1]!);
  for (const m of source.matchAll(dynamicRe)) hits.push(m[1]!);
  return hits;
}

test("[AG-05] run-controller.ts 与 modules/runs/* 零反向导入 governance/", () => {
  const files = [
    join(ROOT, "apps/daemon/src/run-controller.ts"),
    ...listTsFiles(join(ROOT, "apps/daemon/src/modules/runs")),
  ];
  assert.ok(files.length >= 8, `expected at least 8 run module files, got ${files.length}`);
  for (const file of files) {
    const src = readFileSync(file, "utf8");
    const imports = findGovernanceImports(src);
    assert.deepEqual(
      imports,
      [],
      `${file} 仍存在 governance/ 反向导入：${imports.join(", ")}`,
    );
  }
});

test("[AG-06] run-controller.ts、runtime-v2.ts 及其全部拆分子模块均 ≤ 1,200 行", () => {
  const files = [
    join(ROOT, "apps/daemon/src/run-controller.ts"),
    ...listTsFiles(join(ROOT, "apps/daemon/src/modules/runs")),
    join(ROOT, "packages/runtime/src/runtime-v2.ts"),
    ...listTsFiles(join(ROOT, "packages/runtime/src/v2")),
  ];
  assert.ok(files.length >= 16, `expected at least 16 files, got ${files.length}`);
  for (const file of files) {
    const lines = readFileSync(file, "utf8").split(/\r?\n/).length;
    assert.ok(
      lines <= MAX_BACKEND_LINES,
      `${file} 行数超限：${lines} > ${MAX_BACKEND_LINES}`,
    );
  }
});

test("managed-run-port：contract 导出与 governance/managed-run.ts 同源复用且行为一致", () => {
  assert.equal(govManagedRun.actionRunId, actionRunId);
  assert.equal(govManagedRun.checkManagedPlan, checkManagedPlan);

  const idA = actionRunId({ rootGraphId: "g-root", branchId: "main" }, "act-1");
  const idB = actionRunId({ rootGraphId: "g-root", branchId: "main" }, "act-1");
  const idC = actionRunId({ rootGraphId: "g-root", branchId: "main" }, "act-2");
  assert.equal(idA, idB);
  assert.notEqual(idA, idC);
  assert.match(idA, /^run-g-[0-9a-f]{40}$/);

  const notStarted = lookupManagedRunRecord(
    "/virtual/missing",
    { rootGraphId: "g-root", branchId: "main" },
    "act-1",
    false,
    {
      exists: () => false,
      readText: () => "",
      readMeta: () => undefined,
      joinPath: (...parts) => parts.join("/"),
    },
  );
  assert.deepEqual(notStarted, { state: "not_started" });

  const plan = {
    graphId: "g-root",
    nodes: {
      n1: {
        uid: "n1",
        primitive: "worker",
        execMode: "active",
        config: {
          toolMode: "readonly",
          tools: ["read"],
        },
      },
    },
    reverseAdj: {},
  } as unknown as ExecutionPlanV2;

  const access = checkManagedPlan(
    plan,
    {
      rootGraphId: "g-root",
      branchId: "main",
      orderId: "ord-1",
      attempt: 1,
      stepId: "step-1",
      expected: {
        kind: "artifact",
        summary: "summary",
        criteria: [],
      } as never,
      policyRevision: 1,
      actionId: "act-1",
      chamberPath: [],
      target: { mode: "run_single_node", nodeUid: "n1" },
    },
    {
      allowedUids: new Set(["n1"]),
      goal: "read only check",
    },
  );
  assert.equal(access, "read");

  const parsed = parseManagedRunBudget({
    CALCITE_MANAGED_MAX_PARALLEL: "7",
    CALCITE_MANAGED_MAX_TOOL_CALLS: "12",
    CALCITE_MANAGED_MAX_WALL_MS: "invalid",
  });
  assert.equal(parsed.maxParallel, 7);
  assert.equal(parsed.maxToolCalls, 12);
  assert.equal(parsed.maxWallClockMs, DEFAULT_MANAGED_RUN_BUDGET.maxWallClockMs);
  assert.equal(resolveManagedRunBudget({ CALCITE_MANAGED_MAX_PARALLEL: "3" }).maxParallel, 3);
});

test("managed-run-bridge：managedExecTarget 禁用 run_single_node 自动回滚", () => {
  assert.deepEqual(
    managedExecTarget({ mode: "run_single_node", nodeUid: "w1", rollbackWorkspace: true } as never),
    { mode: "run_single_node", nodeUid: "w1", rollbackWorkspace: false },
  );
  assert.deepEqual(
    managedExecTarget({ mode: "run_to_node", nodeUid: "w1" } as never),
    { mode: "run_to_node", nodeUid: "w1" },
  );
});

test("fanout-policy：区分未声明、有效 workerPrefabId 有界并行扇出与缺 workerPrefabId 兜底告警", () => {
  assert.deepEqual(evaluateFanoutPolicy({}), {
    declared: false,
    supported: false,
    action: "none",
  });
  const supported = evaluateFanoutPolicy({
    fanout: { workerPrefabId: "builtin:engineer", maxConcurrency: 3, join: "json" },
  });
  assert.equal(supported.declared, true);
  assert.equal(supported.supported, true);
  assert.equal(supported.action, "execute_parallel_fanout");
  assert.equal(supported.workerPrefabId, "builtin:engineer");
  assert.equal(supported.maxConcurrency, 3);
  assert.equal(supported.join, "json");

  const invalid = evaluateFanoutPolicy({
    fanout: { workerPrefabId: "" } as never,
  });
  assert.equal(invalid.declared, true);
  assert.equal(invalid.supported, false);
  assert.equal(invalid.action, "warn_single_node_fallback");
  assert.equal(invalid.eventType, "fanout_not_implemented_v2");
  assert.ok(invalid.payload?.message.includes("config.fanout"));
});
