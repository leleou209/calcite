/**
 * Wave C 回归守卫：
 * - 节点脚本/提示词升级为原生 Monaco NodeDocumentSurface（零 CodeMirror 嵌套与脏标记回传）；
 * - 编辑器文档页签支持拖拽直入画布 + Editor → Canvas 保留真实 mount://workspace/ 引用；
 * - Mission Room Worktree Diff / Knowledge Rack / Runroom 产物 / Inspector 交付路径与附件全部直通新版编辑器；
 * - 分屏画布快捷键严格隔离编辑器/弹窗/侧栏焦点 + 全局 Mod+S 防误触。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { WORKBENCH_SRC_DIR } from "./support/read-sources.ts";

const readSrc = (rel: string): string => readFileSync(path.join(WORKBENCH_SRC_DIR, rel), "utf8");

describe("Wave C · Graph ↔ Editor Fusion, Monaco Node Surface & Split Shortcut Isolation", () => {
  it("mounts native Monaco NodeDocumentSurface inside EditorWorkbenchSurface with draggable doc tabs", () => {
    const surface = readSrc("features/workbench-dock/EditorWorkbenchSurface.tsx");
    assert.match(surface, /LazyNodeDocumentSurface/);
    assert.match(surface, /application\/calcite-mount-item/);
    const lines = surface.split(/\r?\n/).length;
    assert.ok(lines <= 620, `EditorWorkbenchSurface.tsx is ${lines}L (expected <= 620L)`);

    const nodeSurface = readSrc("features/workbench-dock/NodeDocumentSurface.tsx");
    assert.match(nodeSurface, /LazyMonacoCodeMount/);
    assert.match(nodeSurface, /saveNodeTabToGraph/);
    assert.match(nodeSurface, /EditorScriptDryRunBar/);
    assert.match(nodeSurface, /workbenchContextBus\.publish/);
    assert.doesNotMatch(nodeSurface, /#[0-9a-fA-F]{3,8}\b/);
  });

  it("connects Mission Room, Runroom, Inspector, and Editor→Canvas with real file links and isolates split shortcuts", () => {
    const wt = readSrc("features/governance/mission/MissionWorktreeSection.tsx");
    assert.match(wt, /mission-summary-file-open/);
    assert.match(wt, /dispatchOpenWorkspaceFile\(\{ path: .*diff: true \}\)/);

    assert.match(readSrc("features/governance/mission/MissionKnowledgeRackPanel.tsx"), /mission-rack-open-editor-btn/);
    assert.match(readSrc("features/runs/tabs/RunArtifactPreview.tsx"), /artifact-preview-open-editor/);
    assert.match(readSrc("units/inspector/sections/NodeRunResultSection.tsx"), /delivery-artifact-open-editor/);
    assert.match(readSrc("units/inspector/sections/NodeSourceEditor.tsx"), /source-attachment-open-editor/);

    const dockShell = readSrc("shell/useWorkbenchDockShell.ts");
    assert.match(dockShell, /references:\s*\[fileRefUri\]/);

    const canvasShortcuts = readSrc("units/canvas/interaction/canvas-shortcuts.ts");
    assert.match(canvasShortcuts, /\.editor-wb-surface/);
    assert.match(canvasShortcuts, /\.monaco-editor/);
    assert.match(canvasShortcuts, /\.afm-backdrop/);

    const hotkeys = readSrc("shell/useWorkbenchModalsAndHotkeys.ts");
    assert.match(hotkeys, /\.editor-wb-surface/);
  });
});
