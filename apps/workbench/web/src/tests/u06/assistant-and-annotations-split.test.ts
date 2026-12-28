/**
 * U06 单元化验收测试：
 * 1. SelectionAdapterRegistry 生命周期（register / capture / reveal / version mismatch / unregister）；
 * 2. F-03 增量决策简报生成器（零模型调用、保留 delta/pending/evidence、权限过滤、游标与作用域隔离）；
 * 3. AG-06 行数红线与 AG-02 样式卫生（后端 ≤ 1,200L，前端 ≤ 800L，0 内联 style 标签，0 硬编码 hex 颜色）；
 * 4. 关键兼容门面与 F-01 配额熔断钩子保留核验。
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { SelectionAdapter } from "@calcite/contract";
import { buildBriefScopeKey, buildIncrementalDecisionBrief } from "../../../../../../packages/copilot/src/core/incremental-brief.ts";
import {
  createSelectionAdapterRegistry,
  SelectionAdapterRegistry,
} from "../../features/annotations/selection-adapter-registry.ts";
import {
  SelectionDraftController,
  UNBOUND_SCOPE,
} from "../../features/annotations/index.ts";

const THIS_DIR = fileURLToPath(new URL(".", import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "../../../../../..");

function listTsFiles(relDir: string): string[] {
  const full = join(REPO_ROOT, relDir);
  if (!existsSync(full)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(full, { withFileTypes: true })) {
    const childRel = join(relDir, entry.name);
    if (entry.isDirectory()) out.push(...listTsFiles(childRel));
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(childRel);
  }
  return out;
}

function countLines(relPath: string): number {
  const text = readFileSync(join(REPO_ROOT, relPath), "utf8");
  return text.split(/\r?\n/).length;
}

test("U06 SelectionAdapterRegistry lifecycle: register, capture, reveal, version mismatch, unregister", async () => {
  const registry = createSelectionAdapterRegistry();
  assert.ok(registry instanceof SelectionAdapterRegistry);

  let captureCalls = 0;
  let revealCalls = 0;
  const mockAdapter: SelectionAdapter<{ canSelect: boolean; currentRev: string }> = {
    id: "editor:code",
    originKind: "asset",
    labelKey: "annotations.code",
    canCapture: (handle) => handle?.canSelect !== false,
    capture: (_ctx, handle) => {
      captureCalls += 1;
      return {
        ref: {
          origin: { kind: "asset", uri: "src/main.ts" },
          revision: handle?.currentRev ?? "rev-1",
          target: {
            kind: "text",
            representation: "source",
            span: { from: 0, to: 5, exact: "hello", before: "", after: " world" },
          },
          snapshot: { label: "main.ts:1", excerpt: "hello", images: [] },
        },
      };
    },
    reveal: (ctx) => {
      revealCalls += 1;
      return { status: "exact", matchedRevision: ctx.ref.revision };
    },
  };

  const dispose = registry.register(mockAdapter);
  assert.equal(registry.get("editor:code"), mockAdapter);
  assert.equal(registry.list().length, 1);
  assert.equal(registry.list("asset").length, 1);
  assert.equal(registry.list("graph").length, 0);

  // canCapture=false blocks capture cleanly
  const blocked = await registry.captureFrom("editor:code", {}, { canSelect: false, currentRev: "rev-1" });
  assert.equal(blocked, null);
  assert.equal(captureCalls, 0);

  // Valid capture returns ref without id/ordinal
  const captured = await registry.captureFrom("editor:code", {}, { canSelect: true, currentRev: "rev-1" });
  assert.ok(captured);
  assert.equal(captureCalls, 1);
  assert.equal(captured.ref.revision, "rev-1");

  // Integrate with SelectionDraftController ordinal allocation
  const draftCtrl = new SelectionDraftController();
  const scope = { workspaceId: "ws-1", graphId: "g-1", branchId: "main", threadId: "t-1" };
  const added = draftCtrl.add(scope, {
    ...captured.ref,
    blobs: {},
  });
  assert.ok(added);
  assert.equal(added.ordinal, 1);

  // Reveal with matching revision delegates to adapter
  const okReveal = await registry.revealRef("editor:code", {
    ref: added,
    expectedRevision: "rev-1",
    preferSnapshotOnMismatch: true,
  });
  assert.equal(okReveal.status, "exact");
  assert.equal(revealCalls, 1);

  // Reveal with mismatched revision and preferSnapshotOnMismatch returns snapshotOnly without calling adapter
  const mismatchReveal = await registry.revealRef("editor:code", {
    ref: added,
    expectedRevision: "rev-2",
    preferSnapshotOnMismatch: true,
  });
  assert.equal(mismatchReveal.status, "snapshotOnly");
  assert.equal(revealCalls, 1);

  // Missing adapter returns snapshotOnly
  const missingReveal = await registry.revealRef("editor:missing", { ref: added });
  assert.equal(missingReveal.status, "snapshotOnly");

  // Dispose removes adapter cleanly
  dispose();
  assert.equal(registry.get("editor:code"), undefined);
  assert.equal(registry.list().length, 0);
  assert.equal(registry.unregister("editor:code"), false);

  // Verify UNBOUND_SCOPE remains usable for adopt flow
  assert.equal(UNBOUND_SCOPE.graphId, "__unbound__");
});

test("U06 F-03 buildIncrementalDecisionBrief: zero model calls, delta cursor, pending items, permission filtering", () => {
  const scopeKey = buildBriefScopeKey({ projectId: "proj-a", threadId: "thread-1", taskId: "task-9" });
  assert.equal(scopeKey, "proj-a::thread-1::task-9");

  const brief = buildIncrementalDecisionBrief({
    scope: { projectId: "proj-a", threadId: "thread-1", taskId: "task-9" },
    sinceSeq: 2,
    objective: "重构 U06 助手单元",
    allowedAccess: ["read"],
    changes: [
      { id: "c1", kind: "message", summary: "旧消息", timestamp: 100, seq: 1 },
      { id: "c2", kind: "run", summary: "旧运行", timestamp: 200, seq: 2 },
      { id: "c3", kind: "proposal", summary: "新增提案 prop-3", timestamp: 300, seq: 3, evidenceRefId: "ev-read" },
      { id: "c4", kind: "governance", summary: "治理变更", timestamp: 400, seq: 4, evidenceRefId: "ev-gov" },
    ],
    pendingItems: [
      { id: "p1", kind: "proposal_review", title: "审阅 prop-3", severity: "blocking", evidenceRefId: "ev-read" },
      { id: "p2", kind: "gate_approval", title: "审批治理单", severity: "warn", evidenceRefId: "ev-gov" },
    ],
    evidenceRefs: [
      { id: "ev-read", kind: "proposal", label: "提案 diff", requiredAccess: "read" },
      { id: "ev-write", kind: "file", label: "写入草稿", requiredAccess: "write" },
      { id: "ev-gov", kind: "governance_report", label: "内部治理报告", requiredAccess: "governance" },
    ],
    generatedAt: 123456,
  });

  assert.equal(brief.modelCallsTriggered, 0);
  assert.equal(brief.fromSeq, 2);
  assert.equal(brief.latestSeq, 4);
  assert.equal(brief.hasUpdates, true);
  assert.equal(brief.deltaCount, 2);
  assert.deepEqual(brief.deltas.map((d) => d.id), ["c3", "c4"]);
  // Evidence ref to unauthorized item is stripped
  assert.equal(brief.deltas[0]?.evidenceRefId, "ev-read");
  assert.equal(brief.deltas[1]?.evidenceRefId, undefined);
  assert.equal(brief.pendingItems[0]?.evidenceRefId, "ev-read");
  assert.equal(brief.pendingItems[1]?.evidenceRefId, undefined);
  assert.equal(brief.evidenceRefs.length, 1);
  assert.equal(brief.filteredEvidenceCount, 2);
  assert.match(brief.summaryText, /新增变化 2 项/);
  assert.match(brief.summaryText, /1 项阻塞/);
  assert.match(brief.summaryText, /已按当前权限隐藏 2 条引用/);

  // No new changes and no pending items
  const idleBrief = buildIncrementalDecisionBrief({
    scope: { projectId: "proj-a", threadId: "thread-1" },
    sinceSeq: 10,
    changes: [{ id: "c1", kind: "message", summary: "旧", timestamp: 1, seq: 5 }],
    pendingItems: [],
    evidenceRefs: [],
  });
  assert.equal(idleBrief.modelCallsTriggered, 0);
  assert.equal(idleBrief.hasUpdates, false);
  assert.equal(idleBrief.latestSeq, 10);
});

test("U06 AG-06 line budgets & AG-02 style hygiene (0 style tags, 0 hex colors in frontend)", () => {
  const backendFiles = [
    ...listTsFiles("packages/copilot/src/tools"),
    ...listTsFiles("packages/copilot/src/core"),
    "packages/copilot/src/tools.ts",
    "packages/copilot/src/assistant-service.ts",
    ...listTsFiles("apps/daemon/src/modules/assistant"),
    "apps/daemon/src/assistant-ports.ts",
  ];
  assert.ok(backendFiles.length >= 16, `Expected >= 16 backend U06 files, got ${backendFiles.length}`);
  for (const rel of backendFiles) {
    const lines = countLines(rel);
    assert.ok(lines <= 1200, `AG-06 backend violation: ${rel} has ${lines} lines (max 1200)`);
  }

  const frontendFiles = [
    ...listTsFiles("apps/workbench/web/src/features/assistant"),
    ...listTsFiles("apps/workbench/web/src/features/annotations"),
    "apps/workbench/web/src/components/AssistantDrawer.tsx",
    "apps/workbench/web/src/lib/conversation-annotations.ts",
    "apps/workbench/web/src/lib/assistant-hud-logic.ts",
  ];
  assert.ok(frontendFiles.length >= 20, `Expected >= 20 frontend U06 files, got ${frontendFiles.length}`);
  for (const rel of frontendFiles) {
    const src = readFileSync(join(REPO_ROOT, rel), "utf8");
    const lines = src.split(/\r?\n/).length;
    assert.ok(lines <= 800, `AG-06 frontend violation: ${rel} has ${lines} lines (max 800)`);
    assert.doesNotMatch(src, /<style\b/i, `Forbidden <style> tag in ${rel}`);
    assert.doesNotMatch(src, /#[0-9a-fA-F]{3,8}\b/, `AG-02 hardcoded hex color in ${rel}`);
  }
});

test("U06 preserves F-01 AssistantAvailabilityPort hooks and B2 IME guards", () => {
  const serviceSrc = readFileSync(join(REPO_ROOT, "packages/copilot/src/assistant-service.ts"), "utf8");
  assert.match(serviceSrc, /AssistantAvailabilityPort/);
  assert.match(serviceSrc, /checkQuotaGate/);
  assert.match(serviceSrc, /acquireRecoveryProbe/);
  assert.match(serviceSrc, /observeError/);
  assert.match(serviceSrc, /recordSuccess/);
  assert.match(serviceSrc, /buildIncrementalDecisionBrief/);

  const composerSrc = readFileSync(
    join(REPO_ROOT, "apps/workbench/web/src/features/assistant/AssistantComposer.tsx"),
    "utf8",
  );
  assert.match(composerSrc, /nativeEvent\.isComposing/);
  assert.match(composerSrc, /shouldSubmitAssistantOnEnter/);
  assert.match(composerSrc, /hasActiveGraph/);
});
