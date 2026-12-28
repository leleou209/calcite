/** 前端回归守卫：右侧栏三态滑块 + ZCode 子智能体/上下文配置台 + Trae 前台切换器 + 外置 CLI 三兄弟 Inspector。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { resolveForegroundAgentDisplay } from "../features/assistant/assistant-agents-api.ts";

const webRoot = resolve(import.meta.dirname, "..");
const read = (rel: string): string => readFileSync(resolve(webRoot, rel), "utf8");

test("右侧栏三态滑块（AI 助手 / 治理 / 上下文）与配置台挂载完整", () => {
  const slider = read("components/RightDockModeSlider.tsx");
  assert.match(slider, /"assistant" \| "governance" \| "context"/);
  assert.match(slider, /data-testid="dock-tab-assistant"/);
  assert.match(slider, /data-testid="dock-tab-governance"/);
  assert.match(slider, /data-testid="dock-tab-context"/);

  const dock = read("shell/WorkbenchRightDock.tsx");
  assert.match(dock, /AssistantControlPanel/);
  assert.match(dock, /data-testid="assistant-context-drawer"/);
});

test("Trae 式前台 Agent 切换器严格区分原生只读助手与外置 CLI 借用引擎", () => {
  const L = (zh: string) => zh;
  const agents = [
    {
      id: "builtin:explore",
      name: "Explore",
      description: "Read-only",
      systemPrompt: "",
      toolProfile: "readonly" as const,
      modelMode: "follow-main" as const,
      enabled: true,
      builtin: true,
      allowForeground: true,
      updatedAt: 0,
    },
  ];
  const clis = [
    {
      id: "ext:claude",
      runtimeId: "claude",
      pluginId: "builtin:claude-agent",
      name: "Claude Code",
      protocol: "claude-stream-json",
      command: "claude",
      available: true,
      version: "2.1.337",
      trusted: true,
    },
  ];

  assert.equal(resolveForegroundAgentDisplay("builtin:assistant", agents, clis, L).kind, "default");
  assert.equal(resolveForegroundAgentDisplay("builtin:explore", agents, clis, L).kind, "role");
  assert.equal(resolveForegroundAgentDisplay("ext:claude", agents, clis, L).kind, "external-cli");

  const composer = read("features/assistant/AssistantComposer.tsx");
  assert.match(composer, /data-testid="assistant-foreground-agent-btn"/);
  assert.match(composer, /AssistantForegroundAgentPicker/);
});

test("外置 CLI Inspector 补齐 pi-json、argsTemplate、env 与零裸 hex 样式纪律", () => {
  const insp = read("units/inspector/sections/NodePluginRuntimeSection.tsx");
  assert.match(insp, /pi-json/);
  assert.match(insp, /builtin:agent-claude/);
  assert.match(insp, /builtin:agent-pi/);
  assert.match(insp, /ext-agent-args-input/);
  assert.match(insp, /ext-agent-env-key-input/);

  const css = read("styles/05-features/assistant-studio.css");
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/, "assistant-studio.css 必须 100% 使用语义 CSS Token，禁止硬编码 hex");

  const modalCss = read("styles/05-features/assistant-studio-modals.css");
  assert.doesNotMatch(modalCss, /#[0-9a-fA-F]{3,8}\b/, "assistant-studio-modals.css 必须 100% 使用语义 CSS Token，禁止硬编码 hex");
  const zMatch = modalCss.match(/\.afm-backdrop[\s\S]*?z-index:\s*(\d+)/);
  assert.ok(zMatch, "afm-backdrop must declare explicit z-index");
  assert.ok(Number(zMatch[1]) > 100 && Number(zMatch[1]) < 200, "afm-backdrop z-index must sit above drawers/modals and below CalciteSelect (200)");
});

test("提示词与上下文台采用三层梯度收纳 + 统一弹窗表单（零侧栏常驻裸表单堆砌）", () => {
  const files = [
    "features/assistant/AssistantFormModal.tsx",
    "features/assistant/AssistantControlPanel.tsx",
    "features/assistant/AssistantContextTab.tsx",
    "features/assistant/AssistantContextModals.tsx",
    "features/assistant/AssistantSubagentsTab.tsx",
    "features/assistant/AssistantSubagentModals.tsx",
    "styles/05-features/assistant-studio-modals.css",
  ];
  for (const rel of files) {
    const lineCount = read(rel).split(/\r?\n/).length;
    assert.ok(lineCount <= 600, `${rel} is ${lineCount}L (expected <= 600L)`);
  }

  const modal = read("features/assistant/AssistantFormModal.tsx");
  assert.match(modal, /createPortal/);
  assert.match(modal, /role="dialog"/);

  const sub = read("features/assistant/AssistantSubagentsTab.tsx");
  const subModals = read("features/assistant/AssistantSubagentModals.tsx");
  assert.match(sub, /AssistantSubagentModals/);
  assert.match(sub, /main-assistant-edit-prompt-btn/);
  assert.match(sub, /subagent-edit-\$\{agent\.id\}/);
  assert.match(sub, /external-cli-prompt-btn-\$\{cli\.runtimeId\}/);
  assert.match(subModals, /AssistantFormModal/);
  assert.match(subModals, /main-assistant-prompt-modal/);
  assert.match(subModals, /main-assistant-prompt-textarea/);
  assert.match(subModals, /subagent-editor-modal/);
  assert.match(subModals, /subagent-reset-builtin-btn/);
  assert.match(subModals, /external-cli-config-modal/);

  const ctx = read("features/assistant/AssistantContextTab.tsx");
  const ctxModals = read("features/assistant/AssistantContextModals.tsx");
  assert.match(ctx, /AssistantContextModals/);
  assert.match(ctx, /ctx-overview-section/);
  assert.match(ctxModals, /AssistantFormModal/);
  assert.match(ctxModals, /ctx-main-prompt-modal/);
  assert.match(ctxModals, /ctx-main-prompt-textarea/);
  assert.match(ctxModals, /ctx-main-prompt-save-btn/);
  assert.match(ctxModals, /ctx-thread-prompt-modal/);
  assert.match(ctxModals, /ctx-thread-prompt-textarea/);
  assert.match(ctxModals, /ctx-effective-preview-modal/);
  assert.match(ctxModals, /effectivePromptPreview/);
  assert.match(ctxModals, /ctx-summary-modal/);
  assert.match(ctxModals, /ctx-pin-modal/);
  assert.match(ctxModals, /ctx-policy-modal/);
});
