import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { suggestSnapshotTitle } from "../lib/snapshot-title.ts";
import { computeAnnotationSpawnPoint, createCanvasAnnotation } from "../units/canvas/view/canvas-annotations-store.ts";
import type { Topology } from "../types.ts";

const webSrc = resolve(import.meta.dirname ?? process.cwd(), "..");
const readSrc = (rel: string): string => readFileSync(resolve(webSrc, rel), "utf8");

describe("QA comprehensive remediation regression guards", () => {
  it("BUG-11: suggestSnapshotTitle counts Record<string, Edge> edges without rendering undefined", () => {
    const topo = {
      id: "g1",
      name: "主产线",
      version: 3,
      nodes: {
        n1: { uid: "n1", primitive: "source", lifecycle: "active", execMode: "active", overrides: {} },
        n2: { uid: "n2", primitive: "script", lifecycle: "active", execMode: "active", overrides: {} },
        n3: { uid: "n3", primitive: "sink", lifecycle: "archived", execMode: "active", overrides: {} },
      },
      edges: {
        e1: { id: "e1", from: "n1", to: "n2", kind: "required", enabled: true },
        e2: { id: "e2", from: "n2", to: "n3", kind: "required", enabled: false },
      },
    } as unknown as Topology;

    const titleZh = suggestSnapshotTitle({ topology: topo, nextVersion: 4, locale: "zh-CN" });
    assert.ok(!titleZh.includes("undefined"), `title must not contain undefined: ${titleZh}`);
    assert.match(titleZh, /2 节点 \/ 1 连线/);

    const titleEn = suggestSnapshotTitle({ topology: topo, nextVersion: 4, locale: "en-US" });
    assert.ok(!titleEn.includes("undefined"), `title must not contain undefined: ${titleEn}`);
    assert.match(titleEn, /2 nodes \/ 1 edges/);
  });

  it("BUG-23: new sticky notes default to empty body (relying on placeholder) and spawn below existing nodes", () => {
    const sticky = createCanvasAnnotation({ kind: "sticky" });
    assert.equal(sticky.body, "", "new sticky note should start empty so placeholder never concatenates with user typing");

    const spawn = computeAnnotationSpawnPoint("sticky", 0, {
      n1: { x: 120, y: 80, w: 260, h: 160 },
      n2: { x: 460, y: 100, w: 260, h: 180 },
    });
    assert.equal(spawn.x, 120);
    assert.ok(spawn.y >= 316, `annotation must spawn cleanly below bottom-most node (280 + 36), got y=${spawn.y}`);
  });

  it("BUG-01 / BUG-02 / BUG-03 / BUG-06 / BUG-07 / BUG-08 / BUG-17 structural regression checks", () => {
    const shellCss = readSrc("styles/03-shell-and-navigation.css");
    assert.match(shellCss, /\.workspace-body\s*\{[^}]*overflow:\s*clip;/, "workspace-body must use overflow: clip to prevent offscreen drawer scrollLeft shift");

    const dkh = readSrc("components/DataKnowledgeHub.tsx");
    assert.match(dkh, /prevInitialSubtabRef\.current\s*=\s*next;/, "selectSubtab must sync prevInitialSubtabRef before calling parent onSubtabChange");

    const excal = readSrc("components/ExcalidrawStudioPane.tsx");
    assert.ok(
      excal.indexOf('excalidraw-asset-path.ts') < excal.indexOf('@excalidraw/excalidraw'),
      "excalidraw-asset-path must be imported before @excalidraw/excalidraw",
    );

    const floating = readSrc("units/canvas/view/CanvasFloatingControls.tsx");
    assert.match(floating, /!inChamber\s*&&\s*\r?\n\s*activeRunId\s*&&/, "TimelineScrubber must hide inside Chamber views");

    const flowCanvas = readSrc("components/FlowCanvas.tsx");
    assert.match(flowCanvas, /::chamber:\$\{chamberPath\.join\("\/"\)\}/, "visual annotations must be scoped by chamberPath");

    const nodeShell = readSrc("units/node/NodeCardShell.tsx");
    assert.match(nodeShell, /onDoubleClick=\{[\s\S]*?handleChamberCardDoubleClick/, "Chamber card must directly handle onDoubleClick");

    const healthDrawer = readSrc("components/GraphHealthDrawer.tsx");
    assert.match(healthDrawer, /event\.key\s*===\s*"Escape"/, "GraphHealthDrawer must close on Escape");
  });

  it("HTML iframe / webview splitter drag shields embedded frames and uses startPaneResizeDrag everywhere", () => {
    const cursorCss = readSrc("styles/cursor-standard.css");
    assert.match(
      cursorCss,
      /html\[data-cursor-lock\]\s+iframe[\s\S]*?html\[data-pane-resizing\]\s+iframe[\s\S]*?pointer-events:\s*none\s*!important;/,
      "cursor-standard.css must disable pointer-events on iframes/webviews during cursor lock & pane resize",
    );

    const cursorTs = readSrc("lib/cursor-standard.ts");
    assert.match(cursorTs, /addEventListener\("mouseup",\s*end,\s*true\)/, "cursor-standard must listen to capture mouseup as fallback");

    for (const rel of [
      "shell/WorkbenchRightDock.tsx",
      "shell/WorkbenchMainContent.tsx",
      "components/BottomConsole.tsx",
      "components/LeftWorkspaceSidebar.tsx",
      "features/browser/useBrowserDockController.ts",
    ]) {
      const src = readSrc(rel);
      assert.match(src, /startPaneResizeDrag\(/, `${rel} must delegate splitter drag to startPaneResizeDrag`);
      assert.doesNotMatch(src, /window\.addEventListener\("mousemove"/, `${rel} must not bind raw window mousemove without iframe/buttons protection`);
    }
  });
});
