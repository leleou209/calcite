/**
 * Wave A 回归守卫：
 * - EditorBufferStore：切页保稿、干净页签自动热刷新、脏页签外部改盘冲突检测与解决、光标插码总线；
 * - 独立工作区 AI 助手（__workspace__）与 workbenchContextBus 实时上下文打通；
 * - subagent_team 工具组动态解锁枚举、FortuneSheet 公式保真、顶栏上下文态高亮、全局替换刷新接线。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  editorBufferStore,
  makeEditorBufferKey,
} from "../features/workbench-dock/editor-buffer-store.ts";
import { WORKBENCH_SRC_DIR } from "./support/read-sources.ts";

const readSrc = (rel: string): string => readFileSync(path.join(WORKBENCH_SRC_DIR, rel), "utf8");
const REPO_ROOT = path.resolve(WORKBENCH_SRC_DIR, "../../../..");
const readRepo = (rel: string): string => readFileSync(path.join(REPO_ROOT, rel), "utf8");

describe("Wave A · EditorBufferStore & Standalone AI-Editor Synergy", () => {
  it("preserves unsaved drafts across unmount/remount, auto-reloads clean tabs, and raises non-destructive conflicts on dirty tabs", () => {
    editorBufferStore.clearAll();
    const key = makeEditorBufferKey("workspace", "src/demo.ts");

    // 1. 首次加载并编辑为脏草稿
    editorBufferStore.setLoaded(key, { content: "const a = 1;\n", sizeBytes: 13, truncated: false });
    editorBufferStore.setDraft(key, "const a = 2;\n");
    assert.equal(editorBufferStore.hasDirty(key), true);

    // 2. 模拟切页重新挂载：setLoaded 不得覆盖未保存草稿
    const kept = editorBufferStore.setLoaded(key, { content: "const a = 1;\n", sizeBytes: 13, truncated: false });
    assert.equal(kept.content, "const a = 2;\n");
    assert.equal(kept.diskConflict, null);

    // 3. 外部写盘（AI 子智能体修改磁盘）：脏草稿触发非破坏性冲突
    const conflictRes = editorBufferStore.applyExternalDiskRead(key, "const a = 99;\n", 14);
    assert.equal(conflictRes.status, "conflict");
    assert.equal(conflictRes.entry?.diskConflict?.diskContent, "const a = 99;\n");
    assert.equal(conflictRes.entry?.content, "const a = 2;\n");

    // 4. 选择加载磁盘最新版
    const reloaded = editorBufferStore.resolveConflict(key, "reload");
    assert.equal(reloaded?.content, "const a = 99;\n");
    assert.equal(reloaded?.savedContent, "const a = 99;\n");
    assert.equal(reloaded?.diskConflict, null);
    assert.equal(editorBufferStore.hasDirty(key), false);

    // 5. 干净状态下外部再次改盘：静默自动热更新
    const autoRes = editorBufferStore.applyExternalDiskRead(key, "const a = 100;\n", 15);
    assert.equal(autoRes.status, "reloaded");
    assert.equal(autoRes.entry?.content, "const a = 100;\n");

    // 6. 关闭清理
    editorBufferStore.evict(key);
    assert.equal(editorBufferStore.get(key), undefined);
  });

  it("verifies Wave A cross-pillar fixes across copilot, daemon, and workbench", () => {
    const toolGroups = readRepo("packages/copilot/src/tools/tool-groups.ts");
    assert.match(toolGroups, /Type\.Enum\(\[[^\]]*"subagent_team"[^\]]*\]\)/);

    const store = readRepo("packages/copilot/src/assistant-store.ts");
    assert.match(store, /WORKSPACE_ASSISTANT_GRAPH_ID\s*=\s*"__workspace__"/);

    const chip = readSrc("features/assistant/AssistantIdeContextChip.tsx");
    assert.match(chip, /useLiveEditorContext/);
    assert.match(chip, /workbenchContextBus\.subscribe/);
    assert.doesNotMatch(chip, /if \(!isIdeHostMode\(\) \|\| !ctx\?\.filePath\) return null;/);

    const sheet = readSrc("features/editor-kernels/FortuneSheetMount.tsx");
    const fIdx = sheet.indexOf("typeof cell.f");
    const mIdx = sheet.indexOf("typeof cell.m");
    assert.ok(fIdx > 0 && mIdx > fIdx, "FortuneSheet cellToString must preserve formula cell.f before display cell.m");

    const shell = readSrc("components/Shell.tsx");
    assert.match(shell, /props\.assistantContextOpen/);

    const mainContent = readSrc("shell/WorkbenchMainContent.tsx");
    assert.match(mainContent, /onOpenVaultManual=\{\(\) => props\.onOpenKindTab\("data-knowledge", "vault"\)\}/);

    const sidebar = readSrc("components/LeftWorkspaceSidebar.tsx");
    assert.match(sidebar, /onFilesReplaced=\{\(\) => props\.onWorkspaceFilesReplaced\?\.\(\)\}/);
  });
});
