/**
 * U04 · Canvas 6-layer kernel, D-06 chamber run scope parity, CanvasOverlaySlot & AG-01/02/06 gates.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { EdgeDef, NodeInstance, SlotMeta, Topology } from "../../types.ts";
import { resolveChamberSingleRunScope } from "../../units/canvas/chamber/chamber-run-scope.ts";
import {
  resolveActiveOverlayContributions,
  type CanvasOverlayContext,
  type CanvasOverlayContribution,
} from "../../units/canvas/overlays/canvas-overlay-registry.ts";
import {
  CHAMBER_INPUT_BUS_UID,
  CHAMBER_OUTPUT_BUS_UID,
} from "../../lib/port-wiring.ts";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_SRC_DIR = path.resolve(TEST_DIR, "../..");
const CANVAS_UNIT_DIR = path.join(WEB_SRC_DIR, "units/canvas");

const INLINE_STYLE_RE = /<style(?![a-zA-Z0-9_-])/g;
const HARDCODED_HEX_RE = /#(?:ffffff|fff|000000|000|f8fafc|111111|111)(?![0-9a-fA-F])/gi;

function makeNode(
  uid: string,
  extra: Partial<NodeInstance> = {},
): NodeInstance {
  return {
    uid,
    primitive: "worker",
    overrides: { label: uid },
    lifecycle: "active",
    execMode: "active",
    ...extra,
  };
}

function makeEdge(
  id: string,
  from: string,
  to: string,
  extra: Partial<EdgeDef> = {},
): EdgeDef {
  return {
    id,
    from,
    to,
    fromPort: "out",
    toPort: "in",
    kind: "required",
    enabled: true,
    ...extra,
  };
}

function makeTopology(nodes: NodeInstance[], edges: EdgeDef[]): Topology {
  return {
    schemaVersion: 2,
    id: "chamber-test",
    name: "Chamber Test",
    version: 1,
    profileTags: [],
    maxLoopCount: 3,
    blackboard: {},
    nodes: Object.fromEntries(nodes.map((n) => [n.uid, n])),
    edges: Object.fromEntries(edges.map((e) => [e.id, e])),
  };
}

function readySlot(latestEntry = 1): SlotMeta {
  return { latestEntry } as SlotMeta;
}

function pinnedSlot(): SlotMeta {
  return { pin: { pinned: true } } as unknown as SlotMeta;
}

function listAllSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      results.push(...listAllSourceFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry)) {
      results.push(full);
    }
  }
  return results.sort();
}

// ─── D-06: resolveChamberSingleRunScope ──────────────────────────────────

test("D-06 resolveChamberSingleRunScope: linear chain computes full upstream closure", () => {
  const topo = makeTopology(
    [makeNode(CHAMBER_INPUT_BUS_UID), makeNode("a"), makeNode("b"), makeNode("c"), makeNode(CHAMBER_OUTPUT_BUS_UID)],
    [
      makeEdge("e0", CHAMBER_INPUT_BUS_UID, "a"),
      makeEdge("e1", "a", "b"),
      makeEdge("e2", "b", "c"),
      makeEdge("e3", "c", CHAMBER_OUTPUT_BUS_UID),
    ],
  );

  const scope = resolveChamberSingleRunScope(topo, "c");
  assert.equal(scope.found, true);
  assert.equal(scope.mode, "run_to_node");
  assert.deepEqual(scope.unreadyDirectUpstreams, ["b"]);
  assert.deepEqual(scope.requiredUpstreamClosure, ["a", "b"]);
  assert.deepEqual(scope.executionNodeUids, ["a", "b", "c"]);
  assert.deepEqual(scope.reusedUpstreamUids, []);
});

test("D-06 resolveChamberSingleRunScope: ready direct upstream allows single-node run", () => {
  const topo = makeTopology(
    [makeNode("a"), makeNode("b"), makeNode("c")],
    [makeEdge("e1", "a", "b"), makeEdge("e2", "b", "c")],
  );

  const scopeWithOutput = resolveChamberSingleRunScope(topo, "c", { b: readySlot(2) });
  assert.equal(scopeWithOutput.found, true);
  assert.equal(scopeWithOutput.mode, "run_single_node");
  assert.deepEqual(scopeWithOutput.unreadyDirectUpstreams, []);
  assert.deepEqual(scopeWithOutput.executionNodeUids, ["c"]);
  assert.deepEqual(scopeWithOutput.reusedUpstreamUids, ["b"]);

  const scopeWithPin = resolveChamberSingleRunScope(topo, "c", { b: pinnedSlot() });
  assert.equal(scopeWithPin.mode, "run_single_node");
  assert.deepEqual(scopeWithPin.executionNodeUids, ["c"]);
  assert.deepEqual(scopeWithPin.reusedUpstreamUids, ["b"]);
});

test("D-06 resolveChamberSingleRunScope: branching closure skips unrelated, optional, disabled, archived & muted", () => {
  const topo = makeTopology(
    [
      makeNode("a"),
      makeNode("b"),
      makeNode("d"),
      makeNode("target"),
      makeNode("unrelated_e"),
      makeNode("unrelated_f"),
      makeNode("opt_node"),
      makeNode("disabled_node"),
      makeNode("archived_node", { lifecycle: "archived" }),
      makeNode("muted_node", { execMode: "mute" }),
    ],
    [
      makeEdge("e1", "a", "target", { kind: "required" }),
      makeEdge("e2", "b", "d", { kind: "conditional" }),
      makeEdge("e3", "d", "target", { kind: "required" }),
      makeEdge("e4", "unrelated_e", "unrelated_f"),
      makeEdge("e5", "opt_node", "target", { kind: "optional" }),
      makeEdge("e6", "disabled_node", "target", { enabled: false }),
      makeEdge("e7", "archived_node", "target"),
      makeEdge("e8", "muted_node", "target"),
      makeEdge("e9", "target", "opt_node", { kind: "reject" }),
    ],
  );

  const scope = resolveChamberSingleRunScope(topo, "target");
  assert.equal(scope.found, true);
  assert.equal(scope.mode, "run_to_node");
  assert.deepEqual(new Set(scope.requiredUpstreamClosure), new Set(["a", "b", "d"]));
  // Topological order: b must precede d, and a/b/d must all precede target.
  assert.ok(scope.executionNodeUids.indexOf("b") < scope.executionNodeUids.indexOf("d"));
  assert.ok(scope.executionNodeUids.indexOf("d") < scope.executionNodeUids.indexOf("target"));
  assert.ok(scope.executionNodeUids.indexOf("a") < scope.executionNodeUids.indexOf("target"));
  assert.equal(scope.executionNodeUids.at(-1), "target");
  assert.equal(scope.executionNodeUids.includes("unrelated_e"), false);
  assert.equal(scope.executionNodeUids.includes("opt_node"), false);
  assert.equal(scope.executionNodeUids.includes("disabled_node"), false);
  assert.equal(scope.executionNodeUids.includes("archived_node"), false);
  assert.equal(scope.executionNodeUids.includes("muted_node"), false);
});

test("D-06 resolveChamberSingleRunScope: partial diamond reuses ready branch only", () => {
  const topo = makeTopology(
    [makeNode("a"), makeNode("b"), makeNode("c"), makeNode("d")],
    [
      makeEdge("e1", "a", "b"),
      makeEdge("e2", "a", "c"),
      makeEdge("e3", "b", "d"),
      makeEdge("e4", "c", "d"),
    ],
  );

  const scope = resolveChamberSingleRunScope(topo, "d", { b: readySlot(1) });
  assert.equal(scope.mode, "run_to_node");
  assert.deepEqual(scope.unreadyDirectUpstreams, ["c"]);
  assert.deepEqual(scope.reusedUpstreamUids, ["b"]);
  assert.deepEqual(scope.executionNodeUids, ["a", "c", "d"]);
});

test("D-06 resolveChamberSingleRunScope: cycle-safe and missing node safe", () => {
  const cyclic = makeTopology(
    [makeNode("a"), makeNode("b")],
    [makeEdge("e1", "a", "b"), makeEdge("e2", "b", "a")],
  );
  const cycScope = resolveChamberSingleRunScope(cyclic, "b");
  assert.equal(cycScope.found, true);
  assert.deepEqual(cycScope.executionNodeUids, ["a", "b"]);

  const missing = resolveChamberSingleRunScope(cyclic, "nonexistent");
  assert.deepEqual(missing, {
    found: false,
    mode: "run_single_node",
    unreadyDirectUpstreams: [],
    requiredUpstreamClosure: [],
    executionNodeUids: [],
    reusedUpstreamUids: [],
  });

  const empty = resolveChamberSingleRunScope(null, "a");
  assert.equal(empty.found, false);
});

// ─── CanvasOverlaySlot ────────────────────────────────────────────────────

test("CanvasOverlaySlot: deterministic ordering, visibility filtering, deduplication & isolation", () => {
  const ctx: CanvasOverlayContext = {
    viewport: { x: 10, y: 20, zoom: 1.2 },
    nodes: [{ uid: "n1", x: 0, y: 0, width: 200, height: 100 }],
    focusedNodeUid: "n1",
    inChamber: false,
  };

  const contribs: CanvasOverlayContribution[] = [
    { id: "u04.hitl", order: 20, render: () => null },
    { id: "u13.governance", order: 5, visible: (c) => !c.inChamber, render: () => null },
    { id: "hidden.static", order: 1, visible: false, render: () => null },
    { id: "tie.b", order: 10, render: () => null },
    { id: "tie.a", order: 10, render: () => null },
    // Duplicate id overrides earlier order/visible
    { id: "u13.governance", order: 3, visible: (c) => !c.inChamber, render: () => "updated" },
  ];

  const active = resolveActiveOverlayContributions(contribs, ctx);
  assert.deepEqual(
    active.map((c) => c.id),
    ["u13.governance", "tie.a", "tie.b", "u04.hitl"],
  );
  assert.equal(active[0]?.render(ctx), "updated");

  // In-chamber context hides predicate-gated governance overlay
  const chamberActive = resolveActiveOverlayContributions(contribs, { ...ctx, inChamber: true });
  assert.deepEqual(
    chamberActive.map((c) => c.id),
    ["tie.a", "tie.b", "u04.hitl"],
  );

  // Confirm isolation error boundary & non-blocking pointerEvents default in source
  const slotSrc = readFileSync(path.join(CANVAS_UNIT_DIR, "overlays/CanvasOverlaySlot.tsx"), "utf8");
  assert.match(slotSrc, /class CanvasOverlayErrorBoundary/);
  assert.match(slotSrc, /componentDidCatch/);
  assert.match(slotSrc, /pointerEvents:\s*item\.pointerEvents\s*\?\?\s*"none"/);
});

// ─── AG-01 / AG-02 / AG-06 & wiring verification ──────────────────────────

test("U04 gates: all canvas unit files & facades are <= 800 lines, 0 inline <style>, 0 hardcoded hex", () => {
  const checkedFiles = [
    path.join(WEB_SRC_DIR, "components/FlowCanvas.tsx"),
    path.join(WEB_SRC_DIR, "components/WiringFlowNodes.tsx"),
    path.join(WEB_SRC_DIR, "lib/flow-graph.ts"),
    path.join(WEB_SRC_DIR, "lib/port-wiring.ts"),
    ...listAllSourceFiles(CANVAS_UNIT_DIR),
  ];

  assert.ok(checkedFiles.length >= 20, `Expected decomposed canvas files, got ${checkedFiles.length}`);

  const lineViolations: string[] = [];
  const styleViolations: string[] = [];
  const hexViolations: string[] = [];

  for (const file of checkedFiles) {
    const rel = path.relative(WEB_SRC_DIR, file).replace(/\\/g, "/");
    const src = readFileSync(file, "utf8");
    const lines = src.split(/\r?\n/).length;
    if (lines > 800) lineViolations.push(`${rel}: ${lines} lines (> 800)`);
    const styleHits = src.match(INLINE_STYLE_RE);
    if (styleHits?.length) styleViolations.push(`${rel}: ${styleHits.length} <style> hit(s)`);
    const hexHits = src.match(HARDCODED_HEX_RE);
    if (hexHits?.length) hexViolations.push(`${rel}: ${hexHits.length} hex hit(s) -> ${hexHits.join(", ")}`);
  }

  assert.deepEqual(lineViolations, [], `[AG-06] File size limit exceeded:\n${lineViolations.join("\n")}`);
  assert.deepEqual(styleViolations, [], `[AG-01] Inline <style> detected:\n${styleViolations.join("\n")}`);
  assert.deepEqual(hexViolations, [], `[AG-02] Hardcoded light/dark hex detected:\n${hexViolations.join("\n")}`);

  // Confirm D-06 & CanvasOverlaySlot are wired into live canvas modules
  const runHandlersSrc = readFileSync(path.join(CANVAS_UNIT_DIR, "view/useCanvasRunHandlers.ts"), "utf8");
  assert.match(runHandlersSrc, /resolveChamberSingleRunScope\(/);
  const minimapSrc = readFileSync(path.join(CANVAS_UNIT_DIR, "view/CanvasMinimapAndStats.tsx"), "utf8");
  assert.match(minimapSrc, /<CanvasOverlaySlot/);
});
