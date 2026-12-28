import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

const WEB_SRC = path.resolve(import.meta.dirname, "../..");

function collectFrontendFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      out.push(...collectFrontendFiles(full));
    } else if (full.endsWith(".ts") || full.endsWith(".tsx")) {
      out.push(full);
    }
  }
  return out;
}

const OWNED_FILES = [
  path.join(WEB_SRC, "components/GovernancePanel.tsx"),
  path.join(WEB_SRC, "lib/governance-view.ts"),
  path.join(WEB_SRC, "api/demo-governance.ts"),
  ...collectFrontendFiles(path.join(WEB_SRC, "features/governance")),
];

test("[AG-06] all U13 frontend files are <= 800 lines", () => {
  const violations: string[] = [];
  for (const file of OWNED_FILES) {
    const lines = readFileSync(file, "utf8").split(/\r?\n/).length;
    if (lines > 800) {
      violations.push(`${path.relative(WEB_SRC, file)}: ${lines} lines (> 800)`);
    }
  }
  assert.deepEqual(violations, [], `AG-06 frontend limit exceeded:\n${violations.join("\n")}`);
});

test("[AG-01] zero <style> tags in U13 frontend files", () => {
  const violations: string[] = [];
  for (const file of OWNED_FILES) {
    const src = readFileSync(file, "utf8");
    if (/<style\b/i.test(src)) {
      violations.push(path.relative(WEB_SRC, file));
    }
  }
  assert.deepEqual(violations, [], `AG-01 <style> tag found in:\n${violations.join("\n")}`);
});

test("[AG-02] zero hardcoded hex colors in U13 frontend files", () => {
  const hexPattern = /#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/g;
  const violations: string[] = [];
  for (const file of OWNED_FILES) {
    const src = readFileSync(file, "utf8");
    // Strip comments and demo proof hash strings (`#3`).
    const clean = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    for (const match of clean.matchAll(hexPattern)) {
      const idx = match.index ?? 0;
      const snippet = clean.slice(Math.max(0, idx - 20), Math.min(clean.length, idx + 20));
      // Allow CSS/id strings that don't represent color literals (e.g. run-demo-1203#3).
      if (/run-demo-\d+#\d/.test(snippet)) continue;
      violations.push(`${path.relative(WEB_SRC, file)}: ${match[0]} in "${snippet.replace(/\n/g, " ")}"`);
    }
  }
  assert.deepEqual(violations, [], `AG-02 hex color literal found:\n${violations.join("\n")}`);
});

test("U13 frontend facades preserve key exports and delegation audit UI", async () => {
  const viewMod = await import("../../lib/governance-view.ts");
  for (const name of [
    "GOVERNANCE_PAGE_DEFAULT",
    "GOVERNANCE_PAGE_MAX",
    "GOVERNANCE_OPEN_LIMITS",
    "ORDER_STATUS_LABELS",
    "ORDER_STATUS_LABELS_EN",
    "ORDER_HOLD_LABELS",
    "ORDER_HOLD_LABELS_EN",
    "REQUEST_STATE_LABELS",
    "REQUEST_STATE_LABELS_EN",
    "REQUEST_KIND_LABELS",
    "REQUEST_KIND_LABELS_EN",
    "GOVERNANCE_ACTION_LABELS_EN",
    "REPORT_KIND_LABELS",
    "REPORT_KIND_LABELS_EN",
    "orderStatusLabel",
    "orderHoldLabel",
    "requestStateLabel",
    "requestKindLabel",
    "governanceActionLabel",
    "reportKindLabel",
    "governanceClientRequestKinds",
    "isTerminalOrderStatus",
    "deriveActiveDiscussionThreads",
    "deriveUserPendingEscalations",
    "derivePendingGovernanceReviews",
    "governanceSignReceipt",
    "governanceDomainKey",
    "sameGovernanceDomain",
    "createGovernanceViewState",
    "beginGovernanceRequest",
    "acceptGovernanceView",
    "failGovernanceRequest",
    "encodeGovernanceCursor",
    "decodeGovernanceCursor",
    "isGovernanceCursorExpired",
    "governanceBalances",
    "hasGovernanceBudgetLedger",
    "mergeGovernancePages",
    "createGovernanceFilter",
    "clearGovernanceFilter",
    "isGovernanceFilterEmpty",
    "governanceFilterKey",
    "applyGovernanceFilter",
    "locateGovernanceItem",
    "projectGovernanceWorkspace",
    "buildReviewTarget",
    "checkReviewTarget",
    "computeGovernanceActions",
    "formatMicros",
    "summarizeGovernancePreview",
    "summarizeRequestPreview",
    "summarizeBalance",
    "governanceStartLimits",
    "parseOptionalDeadlineMinutes",
    "buildGovernanceStartRequest",
    "classifyGovernanceError",
    "classifyGovernanceChangedEvent",
    "findIndependentLegacyDescendants",
    "isLegacyChildrenConfirmError",
    "resolveDeadlineSubmitKey",
  ]) {
    assert.ok(name in viewMod, `lib/governance-view.ts missing export: ${name}`);
  }

  const demoMod = await import("../../api/demo-governance.ts");
  assert.equal(typeof demoMod.DemoGovernance, "function");

  const detailSrc = readFileSync(
    path.join(WEB_SRC, "features/governance/panel/CommanderDetailTab.tsx"),
    "utf8",
  );
  assert.match(detailSrc, /governance-delegation-audit/);
  assert.match(detailSrc, /modelSource/);
  assert.match(detailSrc, /originalBriefText/);
});
