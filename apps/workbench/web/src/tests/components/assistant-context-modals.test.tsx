/**
 * 右侧栏「上下文与提示词 / 智能体」三层收纳 + 弹窗表单交互测试。
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AssistantContextTab } from "../../features/assistant/AssistantContextTab.tsx";
import { AssistantSubagentsTab } from "../../features/assistant/AssistantSubagentsTab.tsx";
import type {
  AssistantContextOverviewView,
  AssistantSubagentView,
  ExternalCliEntryView,
} from "../../features/assistant/assistant-agents-api.ts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const L = (zh: string) => zh;

const SAMPLE_OVERVIEW: AssistantContextOverviewView = {
  graphId: "g-1",
  threadId: "t-1",
  foregroundAgentId: "builtin:assistant",
  externalCliSessions: {},
  messageCount: 6,
  uncompactedCount: 4,
  rollingSummary: undefined,
  pinnedContext: [],
  threadCustomPrompt: "",
  effectivePromptPreview: "[L1 Main Prompt]\n你是方解石前台主助手。",
  contextSettings: {
    keepRecentMessages: 12,
    autoCompactThreshold: 20,
  },
  tokens: {
    total: 320,
    prompt: 195,
    summary: 0,
    pinned: 0,
    messages: 125,
  },
};

const SAMPLE_AGENTS: AssistantSubagentView[] = [
  {
    id: "builtin:explore",
    name: "Explore",
    description: "只读项目检索专家",
    systemPrompt: "Read-only explore prompt",
    toolProfile: "readonly",
    modelMode: "follow-main",
    enabled: true,
    builtin: true,
    customized: false,
    allowForeground: true,
    updatedAt: 1,
  },
];

const SAMPLE_CLIS: ExternalCliEntryView[] = [
  {
    id: "ext:codex",
    runtimeId: "codex",
    pluginId: "builtin:codex-agent",
    name: "Codex CLI",
    protocol: "codex-jsonl",
    command: "codex",
    available: true,
    version: "0.42.0",
    trusted: true,
  },
];

describe("AssistantContextTab & AssistantSubagentsTab · tiered summary + modal forms", () => {
  it("renders zero inline textareas/inputs in Context tab and edits Prompts, Pins, Summary, and Policy via modals", async () => {
    const onSaveMainPrompt = vi.fn(async () => true);
    const onSaveThreadPrompt = vi.fn(async () => true);
    const onCompact = vi.fn(async () => true);
    const onSaveSettings = vi.fn(async () => true);
    const onAddPinned = vi.fn(async () => true);
    const onRemovePinned = vi.fn(async () => true);

    const { container } = render(
      <AssistantContextTab
        L={L}
        activeGraphId="g-1"
        activeGraphName="研发主线"
        activeThreadId="t-1"
        loading={false}
        overview={SAMPLE_OVERVIEW}
        mainPrompt={{ prompt: "默认主提示词", defaultPrompt: "默认主提示词", customized: false }}
        busyKey={null}
        onSaveMainPrompt={onSaveMainPrompt}
        onSaveThreadPrompt={onSaveThreadPrompt}
        onCompact={onCompact}
        onSaveSettings={onSaveSettings}
        onAddPinned={onAddPinned}
        onRemovePinned={onRemovePinned}
      />,
    );

    // 侧栏主视图默认零裸 textarea / input，信息按三层梯度收纳
    expect(container.querySelectorAll("textarea").length).toBe(0);
    expect(container.querySelectorAll("input").length).toBe(0);

    // 1. 打开 L1 工作区主提示词弹窗并保存
    fireEvent.click(screen.getByTestId("ctx-main-prompt-edit-btn"));
    expect(screen.getByTestId("ctx-main-prompt-modal")).toBeTruthy();
    fireEvent.change(screen.getByTestId("ctx-main-prompt-textarea"), { target: { value: "新版主提示词" } });
    fireEvent.click(screen.getByTestId("ctx-main-prompt-save-btn"));
    await waitFor(() => expect(onSaveMainPrompt).toHaveBeenCalledWith("新版主提示词"));
    await waitFor(() => expect(screen.queryByTestId("ctx-main-prompt-modal")).toBeNull());

    // 2. 打开 L2 当前会话专属提示词弹窗并保存
    fireEvent.click(screen.getByTestId("ctx-thread-prompt-edit-btn"));
    fireEvent.change(screen.getByTestId("ctx-thread-prompt-textarea"), { target: { value: "只输出 JSON" } });
    fireEvent.click(screen.getByTestId("ctx-thread-prompt-save-btn"));
    await waitFor(() => expect(onSaveThreadPrompt).toHaveBeenCalledWith("只输出 JSON"));

    // 3. 打开生效提示词拼装预览弹窗
    fireEvent.click(screen.getByTestId("ctx-effective-preview-btn"));
    expect(screen.getByTestId("ctx-effective-preview-modal").textContent).toContain("你是方解石前台主助手");
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("ctx-effective-preview-modal")).toBeNull());

    // 4. 打开新增钉选弹窗并提交
    fireEvent.click(screen.getByTestId("ctx-pin-open-btn"));
    fireEvent.change(screen.getByTestId("ctx-pin-label-input"), { target: { value: "编码红线" } });
    fireEvent.change(screen.getByTestId("ctx-pin-value-input"), { target: { value: "禁止裸 hex" } });
    fireEvent.click(screen.getByTestId("ctx-pin-add-btn"));
    await waitFor(() =>
      expect(onAddPinned).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "note", label: "编码红线", value: "禁止裸 hex" }),
      ),
    );

    // 5. 打开窗口与自动压缩策略弹窗并提交
    fireEvent.click(screen.getByTestId("ctx-policy-edit-btn"));
    fireEvent.change(screen.getByTestId("ctx-keep-recent-input"), { target: { value: "10" } });
    fireEvent.change(screen.getByTestId("ctx-compact-threshold-input"), { target: { value: "18" } });
    fireEvent.click(screen.getByTestId("ctx-save-settings-btn"));
    await waitFor(() =>
      expect(onSaveSettings).toHaveBeenCalledWith({ keepRecentMessages: 10, autoCompactThreshold: 18 }),
    );
  });

  it("opens modal forms for New Subagent and External CLI configuration without inline form sprawl", async () => {
    const onSaveAgent = vi.fn(async () => true);
    const onSaveExternalCliConfig = vi.fn(async () => true);

    render(
      <AssistantSubagentsTab
        L={L}
        loading={false}
        agents={SAMPLE_AGENTS}
        externalClis={SAMPLE_CLIS}
        runs={[]}
        mainPrompt={{ prompt: "默认主提示词", defaultPrompt: "默认主提示词", customized: false }}
        externalCliPrompts={{}}
        cliOverrides={{}}
        modelSelectOptions={[{ value: "__follow__", label: "跟随主模型" }]}
        busyKey={null}
        onSaveMainPrompt={async () => true}
        onSaveExternalCliConfig={onSaveExternalCliConfig}
        onProbeCli={async () => true}
        onSaveAgent={onSaveAgent}
        onResetBuiltin={async () => null}
        onQuickModelChange={() => undefined}
        onToggleEnabled={() => undefined}
        onDeleteCustom={() => undefined}
        onAbortRun={() => undefined}
      />,
    );

    // 新建子智能体走弹窗表单
    fireEvent.click(screen.getByTestId("subagent-create-btn"));
    expect(screen.getByTestId("subagent-editor-modal")).toBeTruthy();
    fireEvent.change(screen.getByTestId("subagent-draft-name"), { target: { value: "doc-auditor" } });
    fireEvent.change(screen.getByTestId("subagent-draft-prompt"), { target: { value: "审校全部中文文档" } });
    fireEvent.click(screen.getByTestId("subagent-save-btn"));
    await waitFor(() =>
      expect(onSaveAgent).toHaveBeenCalledWith(
        expect.objectContaining({ name: "doc-auditor", systemPrompt: "审校全部中文文档" }),
      ),
    );
    await waitFor(() => expect(screen.queryByTestId("subagent-editor-modal")).toBeNull());

    // 配置外置 CLI 走弹窗表单（统一保存路径与附加提示词）
    fireEvent.click(screen.getByTestId("external-cli-prompt-btn-codex"));
    expect(screen.getByTestId("external-cli-config-modal")).toBeTruthy();
    fireEvent.change(screen.getByTestId("external-cli-path-codex"), { target: { value: "C:\\tools\\codex.exe" } });
    fireEvent.change(screen.getByTestId("external-cli-prompt-textarea-codex"), {
      target: { value: "Always write concise diffs." },
    });
    fireEvent.click(screen.getByTestId("external-cli-prompt-save-codex"));
    await waitFor(() =>
      expect(onSaveExternalCliConfig).toHaveBeenCalledWith(
        SAMPLE_CLIS[0],
        { command: "C:\\tools\\codex.exe", prompt: "Always write concise diffs." },
      ),
    );
  });
});
