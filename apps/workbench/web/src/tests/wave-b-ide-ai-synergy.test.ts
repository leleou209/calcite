/**
 * Wave B 回归守卫：
 * - 聊天 Markdown 可点击 `path:line` 跳转 + 代码块「复制 / 插入编辑器光标」操作条；
 * - Monaco / Diff / Tiptap 右键 AI 动作套件 & Git AI 提交说明/审查；
 * - 输入框行内 `@` 实时上下文联想（@selection / @problems / @git / @terminal / @file）；
 * - 外置 CLI 前台流式 `onDelta` + `sessionId` 多轮续话 + 上下文透传 + `autorder` 治理隔离与子智能体安全命令防线。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { parseWorkspaceFileRef } from "../features/editor-kernels/editor-ai-events.ts";
import { buildMentionCandidates, extractActiveAtQuery } from "../features/assistant/assistant-mention-logic.ts";
import { WORKBENCH_SRC_DIR } from "./support/read-sources.ts";

const readSrc = (rel: string): string => readFileSync(path.join(WORKBENCH_SRC_DIR, rel), "utf8");
const REPO_ROOT = path.resolve(WORKBENCH_SRC_DIR, "../../../..");
const readRepo = (rel: string): string => readFileSync(path.join(REPO_ROOT, rel), "utf8");

describe("Wave B · VS Code-Grade Chat ↔ Editor Synergy & External CLI Hardening", () => {
  it("parses workspace path:line and path#Lline references accurately while ignoring URLs and traversals", () => {
    assert.deepEqual(parseWorkspaceFileRef("src/App.tsx:42"), { path: "src/App.tsx", line: 42 });
    assert.deepEqual(parseWorkspaceFileRef("apps/workbench/web/src/App.tsx:581:12"), {
      path: "apps/workbench/web/src/App.tsx",
      line: 581,
    });
    assert.deepEqual(parseWorkspaceFileRef("README.md#L15"), { path: "README.md", line: 15 });
    assert.deepEqual(parseWorkspaceFileRef("packages/copilot/src/assistant-store.ts"), {
      path: "packages/copilot/src/assistant-store.ts",
    });
    assert.equal(parseWorkspaceFileRef("https://example.com/foo.ts:10"), null);
    assert.equal(parseWorkspaceFileRef("../secret.env:1"), null);
    assert.equal(parseWorkspaceFileRef("just plain text"), null);
  });

  it("extracts active @ mention queries and builds builtin + fuzzy workspace file candidates", () => {
    assert.deepEqual(extractActiveAtQuery("请看 @app", 7), { start: 3, end: 7, query: "app" });
    assert.deepEqual(extractActiveAtQuery("@git", 4), { start: 0, end: 4, query: "git" });
    assert.equal(extractActiveAtQuery("user@example.com", 16), null);

    const list = buildMentionCandidates({
      query: "app",
      hasActiveGraph: true,
      workspaceEntries: [
        { name: "App.tsx", relativePath: "src/App.tsx", kind: "file", uri: "mount://workspace/src/App.tsx" },
        { name: "notes.md", relativePath: "docs/notes.md", kind: "file", uri: "mount://workspace/docs/notes.md" },
      ],
      L: (zh) => zh,
    });
    assert.ok(list.some((c) => c.label === "@src/App.tsx"));
    assert.ok(!list.some((c) => c.label === "@docs/notes.md"));
  });

  it("verifies AI context menus, Git AI actions, streaming external CLI, governance isolation, and shell guards", () => {
    assert.match(readSrc("features/editor-kernels/MonacoCodeMount.tsx"), /id: "ai-explain"/);
    assert.match(readSrc("features/editor-kernels/MonacoCodeMount.tsx"), /id: "ai-fix"/);
    assert.match(readSrc("features/editor-kernels/MonacoDiffMount.tsx"), /id: "ai-review-diff"/);
    assert.match(readSrc("features/editor-kernels/TiptapRichMarkdownEditor.tsx"), /id: "ai-polish"/);
    assert.match(readSrc("features/workbench-dock/GitSourceControlManager.tsx"), /ide-git-ai-commit-btn/);
    assert.match(readSrc("features/workbench-dock/GitSourceControlManager.tsx"), /ide-git-ai-review-btn/);
    assert.match(readSrc("features/assistant/AssistantComposer.tsx"), /AssistantMentionMenu/);

    const fg = readRepo("packages/copilot/src/core/context-and-foreground.ts");
    assert.match(fg, /if \(input\.governanceActive\) return null;/);
    assert.match(fg, /onDelta:/);
    assert.match(fg, /existingSessionId/);
    assert.match(fg, /baseSystemOverheadTokens/);

    const fileTools = readRepo("packages/copilot/src/subagents/workspace-file-tools.ts");
    assert.match(fileTools, /auth\\\.json/);
    assert.match(fileTools, /\\\.env/);

    const svc = readRepo("packages/copilot/src/assistant-service.ts");
    assert.match(svc, /tool\.name !== "spawn_subagent"/);
    assert.match(svc, /tool\.name !== "launch_agent_team"/);
  });
});
