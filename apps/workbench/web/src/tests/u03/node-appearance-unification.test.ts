/**
 * U03 Node Appearance Unification & Expand/Collapse Parity Tests:
 * - All standard card classes (including shape="media" image/video/board nodes and script nodes)
 *   share a unified corner radius (14px), theme-adaptive surface grammar, and unified NodeCardHeaderBar.
 * - Expanding or collapsing ANY node (especially shape="media" image nodes) keeps the exact same
 *   outer frame, top accent strip, header bar, icon badge, class badge, and top-left collapse chevron.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { NodeClassId } from "../../types.ts";
import type { CalciteFlowNodeData } from "../../units/node/node-card-types.ts";
import { resolveCardBackground, resolveNodeBorderRadius } from "../../units/node/node-card-style-helpers.ts";
import { WORKBENCH_SRC_DIR, readWorkbenchStylesBundle } from "../support/read-sources.ts";

function readRel(rel: string): string {
  return readFileSync(path.join(WORKBENCH_SRC_DIR, rel), "utf8");
}

const dummyData = {} as CalciteFlowNodeData;

const CARD_NODE_CLASSES: NodeClassId[] = [
  "resource",
  "trigger",
  "delivery",
  "agent",
  "verifier",
  "media_image",
  "media_video",
  "bundle_ops",
  "knowledge",
  "collection",
  "script",
  "gate",
  "chamber",
  "subgraph",
];

test("resolveNodeBorderRadius: unified 14px radius across all card classes and identical expanded vs collapsed", () => {
  for (const nodeClass of CARD_NODE_CLASSES) {
    const expanded = resolveNodeBorderRadius({
      data: dummyData,
      nodeClass,
      isCircle: false,
      isEllipse: false,
      isCompact: false,
      isDiamond: false,
      isChamber: nodeClass === "chamber",
      isMediaFrame: false,
      isCollapsed: false,
    });
    const collapsed = resolveNodeBorderRadius({
      data: dummyData,
      nodeClass,
      isCircle: false,
      isEllipse: false,
      isCompact: false,
      isDiamond: false,
      isChamber: nodeClass === "chamber",
      isMediaFrame: false,
      isCollapsed: true,
    });
    assert.equal(expanded.resolvedBorderRadius, 14, `${nodeClass} expanded radius should be unified 14px`);
    assert.equal(collapsed.resolvedBorderRadius, 14, `${nodeClass} collapsed radius should match expanded`);
  }

  // Image/media frame nodes (shape="media") must share the exact same 14px radius expanded & collapsed
  const mediaExpanded = resolveNodeBorderRadius({
    data: dummyData,
    nodeClass: "resource",
    isCircle: false,
    isEllipse: false,
    isCompact: false,
    isDiamond: false,
    isChamber: false,
    isMediaFrame: true,
    isCollapsed: false,
  });
  const mediaCollapsed = resolveNodeBorderRadius({
    data: dummyData,
    nodeClass: "resource",
    isCircle: false,
    isEllipse: false,
    isCompact: false,
    isDiamond: false,
    isChamber: false,
    isMediaFrame: true,
    isCollapsed: true,
  });
  assert.equal(mediaExpanded.resolvedBorderRadius, 14);
  assert.equal(mediaCollapsed.resolvedBorderRadius, mediaExpanded.resolvedBorderRadius);
});

test("resolveCardBackground: media resource nodes match text resource nodes and script uses theme-adaptive NODE_BG", () => {
  const textResBg = resolveCardBackground({
    data: dummyData,
    nodeClass: "resource",
    isChamber: false,
    isDiamond: false,
    isMediaFrame: false,
  });
  const mediaResBg = resolveCardBackground({
    data: dummyData,
    nodeClass: "resource",
    isChamber: false,
    isDiamond: false,
    isMediaFrame: true,
  });
  assert.equal(mediaResBg, textResBg, "shape='media' resource node must share exact background with resource cards");

  const scriptBg = resolveCardBackground({
    data: dummyData,
    nodeClass: "script",
    isChamber: false,
    isDiamond: false,
    isMediaFrame: false,
  });
  assert.match(scriptBg, /var\(--node-bg/, "script card outer shell must adapt to light/dark theme via --node-bg");
  assert.doesNotMatch(scriptBg, /^#152425$/i, "script card shell must not hardcode dark-only #152425");
});

test("NodeCardShell & MediaFrameView: shape='media' renders unified NodeCardHeaderBar in both expanded & collapsed states", () => {
  const shellSrc = readRel("units/node/NodeCardShell.tsx");
  const mediaSrc = readRel("units/node/kinds/media-frame-view.tsx");
  const headerSrc = readRel("units/node/kinds/node-card-header.tsx");

  // NodeCardShell must NOT short-circuit NodeCardHeaderBar before rendering MediaFrameView
  assert.doesNotMatch(
    shellSrc,
    /\)\s*:\s*!isCollapsed\s*&&\s*isMediaFrame\s*\?\s*\(\s*<MediaFrameView[\s\S]*?<NodeCardHeaderBar/,
    "NodeCardHeaderBar must render BEFORE MediaFrameView so expanded & collapsed image nodes share identical chrome",
  );
  assert.match(shellSrc, /<NodeCardHeaderBar[\s\S]*?isMediaFrame=\{isMediaFrame\}/);
  assert.match(shellSrc, /\{!isCollapsed\s*&&\s*isMediaFrame\s*\?\s*\(\s*<MediaFrameView/);

  // MediaFrameView must NOT own a separate bottom collapse button (only NodeCardHeaderBar owns collapse)
  assert.doesNotMatch(
    mediaSrc,
    /flow-node-collapse-/,
    "MediaFrameView must not render a duplicate bottom collapse toggle",
  );

  // Header must expose media kind badge consistently in both expanded & collapsed states
  assert.match(headerSrc, /isMediaFrame\?/);
  assert.match(headerSrc, /图片素材/);

  // CSS must NOT exclude .shape-media from resource node styling
  const styles = readWorkbenchStylesBundle();
  assert.doesNotMatch(
    styles,
    /\[data-node-class="resource"\]:not\(\.shape-media\)/,
    "resource node CSS must apply identically to shape-media image nodes",
  );
});
