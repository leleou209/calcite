/**
 * Wave 3 · Track 3A (U03) unit gates:
 * - [AG-04] NODE_UNIT_REGISTRY covers 100% of SHARED_NODE_SPECS kindIds (unique, complete);
 * - [AG-06] CalciteFlowNode.tsx, NodeDesignPanel.tsx, and ALL files under units/node/ are <= 800 lines;
 * - [AG-01] 0 inline `<style>` tags in CalciteFlowNode.tsx, NodeDesignPanel.tsx, and units/node/**;
 * - [AG-02] 0 hardcoded light/dark hex colors in CalciteFlowNode.tsx, NodeDesignPanel.tsx, and units/node/**;
 * - Export preservation on CalciteFlowNode.tsx & NodeDesignPanel.tsx.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { WORKBENCH_SRC_DIR, listWorkbenchFiles } from "../support/read-sources.ts";
import { SHARED_NODE_SPECS } from "../../../../../../packages/prefab/src/shared-node-specs.ts";
import {
  NODE_UNIT_REGISTRY,
  getNodeUnitSpec,
  resolveNodeUnitSpec,
} from "../../units/node/node-unit-registry.ts";

const INLINE_STYLE_RE = /<style(?![a-zA-Z0-9_-])/g;
const HARDCODED_HEX_RE = /#(?:ffffff|fff|000000|000|f8fafc|111111|111)(?![0-9a-fA-F])/gi;
const SOURCE_MAX_LINES = 800;

function readRel(rel: string): string {
  return readFileSync(path.join(WORKBENCH_SRC_DIR, rel), "utf8");
}

function lineCount(rel: string): number {
  return readRel(rel).split(/\r?\n/).length;
}

test("[AG-04] NODE_UNIT_REGISTRY covers 100% of SHARED_NODE_SPECS kindIds uniquely", () => {
  const sharedIds = SHARED_NODE_SPECS.map((spec) => spec.kindId);
  const uiIds = NODE_UNIT_REGISTRY.map((spec) => spec.kindId);

  assert.ok(sharedIds.length >= 15, `Expected >= 15 SHARED_NODE_SPECS, got ${sharedIds.length}`);
  assert.equal(new Set(sharedIds).size, sharedIds.length, "SHARED_NODE_SPECS kindIds must be unique");
  assert.equal(new Set(uiIds).size, uiIds.length, "NODE_UNIT_REGISTRY kindIds must be unique");
  assert.deepEqual(
    [...uiIds].sort(),
    [...sharedIds].sort(),
    "NODE_UNIT_REGISTRY must cover 100% of SHARED_NODE_SPECS kindIds",
  );

  for (const spec of NODE_UNIT_REGISTRY) {
    assert.equal(spec.shared.kindId, spec.kindId, `shared.kindId mismatch for ${spec.kindId}`);
    assert.equal(typeof spec.CardBody, "function", `CardBody must be a component function for ${spec.kindId}`);
    assert.equal(getNodeUnitSpec(spec.kindId), spec, `getNodeUnitSpec must return registered spec for ${spec.kindId}`);

    const resolved = resolveNodeUnitSpec({
      primitive: spec.shared.primitive,
      config: spec.shared.defaultConfigPatch ? spec.shared.defaultConfigPatch() : { nodeClass: spec.kindId },
    });
    assert.equal(resolved.kindId, spec.kindId, `resolveNodeUnitSpec must round-trip ${spec.kindId}`);
  }
});

test("[AG-06 / AG-01 / AG-02] CalciteFlowNode.tsx, NodeDesignPanel.tsx, and units/node/** satisfy line & hygiene gates", () => {
  const unitFiles = listWorkbenchFiles("units/node", [".ts", ".tsx"]);
  assert.ok(unitFiles.length >= 10, `Expected cohesive modules under units/node/, got ${unitFiles.length}`);

  const targets = [
    "components/CalciteFlowNode.tsx",
    "components/NodeDesignPanel.tsx",
    ...unitFiles,
  ];

  const violations: string[] = [];
  for (const rel of targets) {
    const src = readRel(rel);
    const lines = src.split(/\r?\n/).length;
    if (lines > SOURCE_MAX_LINES) {
      violations.push(`[AG-06] ${rel}: ${lines} lines > ${SOURCE_MAX_LINES}`);
    }
    const styleMatches = src.match(INLINE_STYLE_RE);
    if (styleMatches && styleMatches.length > 0) {
      violations.push(`[AG-01] ${rel}: ${styleMatches.length} inline <style> tag(s)`);
    }
    const hexMatches = src.match(HARDCODED_HEX_RE);
    if (hexMatches && hexMatches.length > 0) {
      violations.push(`[AG-02] ${rel}: ${hexMatches.length} hardcoded hex color(s): ${hexMatches.join(", ")}`);
    }
  }

  assert.equal(violations.length, 0, `U03 hygiene gate failed:\n${violations.join("\n")}`);
});

test("U03 facade exports & zero native <select> in NodeDesignPanel", () => {
  const flowNodeSrc = readRel("components/CalciteFlowNode.tsx");
  for (const sym of [
    "CalciteFlowNode",
    "calciteNodeTypes",
    "normalizeExposedControlOptions",
    "clampExposedControlNumber",
    "generateRandomSeed",
    "readExposedBindPath",
    "fallbackValueForControl",
    "resolveExposedControlValue",
    "CalciteFlowNodeData",
    "CalciteFlowNodeType",
  ]) {
    assert.ok(flowNodeSrc.includes(sym), `CalciteFlowNode.tsx facade must preserve export ${sym}`);
  }
  assert.ok(lineCount("components/CalciteFlowNode.tsx") <= 120, "CalciteFlowNode.tsx must be a thin facade");

  const designSrc = readRel("components/NodeDesignPanel.tsx");
  assert.match(designSrc, /export function NodeDesignPanel\b/);
  assert.match(designSrc, /export interface NodeDesignPanelProps\b/);
  assert.match(designSrc, /NodeDesignPortEditor/);
  assert.doesNotMatch(designSrc, /<select\b/i, "NodeDesignPanel must not use native <select>");

  const unitIndex = readRel("units/node/index.ts");
  assert.match(unitIndex, /NODE_UNIT_REGISTRY/);
  assert.match(unitIndex, /NodeCardShell/);
  assert.match(unitIndex, /NodeDesignPortEditor/);
});
