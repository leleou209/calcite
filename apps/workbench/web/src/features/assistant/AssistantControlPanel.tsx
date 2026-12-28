/**
 * 右侧栏第三态：「上下文与智能体配置台」（薄组装外壳）。
 *
 * 子模块：
 * - `AssistantSubagentsTab.tsx`：层级卡片 + 弹窗表单（前台主助手 / 子智能体 / 外置 CLI / 运行记录）；
 * - `AssistantContextTab.tsx`：三层阶梯收纳（上下文概览 → 提示词栈 → 记忆与策略），全部表单编辑走居中弹窗。
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { IconClose, UiIcon } from "../../components/icons.tsx";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import type { ServerTruthState } from "../../store/server-truth.ts";
import {
  abortSubagentRun,
  compactAssistantContext,
  deleteAssistantAgent,
  fetchAssistantAgents,
  fetchAssistantContext,
  probeExternalCliApi,
  saveAssistantPromptApi,
  saveExternalCliOverrideApi,
  updateAssistantContextConfig,
  upsertAssistantAgent,
  type AssistantAgentsUpsertPayload,
  type AssistantContextOverviewView,
  type AssistantPinnedContextView,
  type AssistantSubagentView,
  type ExternalCliEntryView,
  type MainAssistantPromptView,
  type SubagentRunView,
} from "./assistant-agents-api.ts";
import { AssistantContextTab } from "./AssistantContextTab.tsx";
import { AssistantSubagentsTab } from "./AssistantSubagentsTab.tsx";

export type AssistantControlSubTab = "subagents" | "context";

export interface AssistantControlPanelProps {
  locale: LocaleId;
  server: ServerTruthState;
  authToken?: string;
  activeGraphId: string | null;
  activeGraphName?: string | null;
  activeThreadId: string | null;
  dockSwitcher?: ReactNode;
  onClose?: () => void;
  onNotify?: (message: string, tone?: "info" | "success" | "warn" | "error") => void;
  onOpenFile?: (relPath: string) => void;
  onCatalogUpdated?: () => void;
  onAgentsUpdated?: (agents: AssistantSubagentView[]) => void;
  onExternalClisUpdated?: (clis: ExternalCliEntryView[]) => void;
}

export function AssistantControlPanel(props: AssistantControlPanelProps) {
  const { locale, server, activeGraphId, activeGraphName, activeThreadId } = props;
  const L = useCallback((zh: string, en: string) => pickLocale(locale, zh, en), [locale]);
  const baseUrl = server.connection.baseUrl;
  const token = props.authToken;

  const [subTab, setSubTab] = useState<AssistantControlSubTab>("subagents");
  const [loading, setLoading] = useState(false);
  const [agents, setAgents] = useState<AssistantSubagentView[]>([]);
  const [externalClis, setExternalClis] = useState<ExternalCliEntryView[]>([]);
  const [runs, setRuns] = useState<SubagentRunView[]>([]);
  const [cliOverrides, setCliOverrides] = useState<Record<string, string>>({});
  const [mainPrompt, setMainPrompt] = useState<MainAssistantPromptView | null>(null);
  const [externalCliPrompts, setExternalCliPrompts] = useState<Record<string, string>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const [ctxLoading, setCtxLoading] = useState(false);
  const [ctxOverview, setCtxOverview] = useState<AssistantContextOverviewView | null>(null);

  const modelSelectOptions = useMemo(() => {
    const opts: Array<{ value: string; label: string }> = [
      { value: "__follow__", label: L("跟随主模型", "Follow Main Model") },
    ];
    for (const m of server.models) {
      if (!m.configured) continue;
      opts.push({ value: `${m.providerId}::${m.id}`, label: `${m.name || m.id} (${m.providerId})` });
    }
    return opts;
  }, [L, server.models]);

  const loadCatalog = useCallback(async (opts?: { refreshProbes?: boolean }) => {
    if (!baseUrl) return;
    setLoading(true);
    try {
      const res = await fetchAssistantAgents(baseUrl, token, opts);
      const nextAgents = res.assistantAgents ?? [];
      const nextClis = res.externalClis ?? [];
      setAgents(nextAgents);
      setExternalClis(nextClis);
      setRuns(res.runs ?? []);
      if (res.mainAssistantPrompt) setMainPrompt(res.mainAssistantPrompt);
      setExternalCliPrompts(res.externalCliPrompts ?? {});
      setCliOverrides(res.cliOverrides ?? {});
      props.onAgentsUpdated?.(nextAgents);
      props.onExternalClisUpdated?.(nextClis);
    } catch (err) {
      props.onNotify?.(L(`加载子智能体目录失败：${(err as Error).message}`, `Failed to load subagents: ${(err as Error).message}`), "warn");
    } finally {
      setLoading(false);
    }
  }, [L, baseUrl, props, token]);

  const loadContext = useCallback(async () => {
    if (!baseUrl || !activeGraphId || !activeThreadId) {
      setCtxOverview(null);
      return;
    }
    setCtxLoading(true);
    try {
      const res = await fetchAssistantContext(baseUrl, token, activeGraphId, activeThreadId);
      setCtxOverview(res.context);
      if (res.context.mainAssistantPrompt) setMainPrompt(res.context.mainAssistantPrompt);
    } catch (err) {
      console.debug("[AssistantControlPanel] loadContext failed:", err);
      setCtxOverview(null);
    } finally {
      setCtxLoading(false);
    }
  }, [activeGraphId, activeThreadId, baseUrl, token]);

  useEffect(() => {
    void loadCatalog();
  }, [loadCatalog]);

  useEffect(() => {
    if (subTab === "context") void loadContext();
  }, [loadContext, subTab]);

  const handleSaveAgent = async (payload: AssistantAgentsUpsertPayload): Promise<boolean> => {
    if (!payload.name.trim()) {
      props.onNotify?.(L("请填写子智能体名称", "Please enter a subagent name"), "warn");
      return false;
    }
    setBusyKey("save-editor");
    try {
      const res = await upsertAssistantAgent(baseUrl, token, payload);
      setAgents(res.assistantAgents);
      props.onAgentsUpdated?.(res.assistantAgents);
      props.onCatalogUpdated?.();
      props.onNotify?.(L(`已保存子智能体「${res.agent.name}」`, `Saved subagent "${res.agent.name}"`), "success");
      return true;
    } catch (err) {
      props.onNotify?.((err as Error).message, "error");
      return false;
    } finally {
      setBusyKey(null);
    }
  };

  const handleQuickModelChange = async (agent: AssistantSubagentView, value: string) => {
    setBusyKey(`model:${agent.id}`);
    try {
      const isFollow = !value || value === "__follow__";
      const [provider, model] = isFollow ? ["", ""] : value.split("::");
      const res = await upsertAssistantAgent(baseUrl, token, {
        id: agent.id,
        name: agent.name,
        modelMode: isFollow ? "follow-main" : "override",
        modelOverride: isFollow ? null : { ...(provider ? { provider } : {}), ...(model ? { model } : {}) },
      });
      setAgents(res.assistantAgents);
      props.onAgentsUpdated?.(res.assistantAgents);
      props.onCatalogUpdated?.();
    } catch (err) {
      props.onNotify?.((err as Error).message, "error");
    } finally {
      setBusyKey(null);
    }
  };

  const handleToggleEnabled = async (agent: AssistantSubagentView) => {
    setBusyKey(`toggle:${agent.id}`);
    try {
      const res = await upsertAssistantAgent(baseUrl, token, {
        id: agent.id,
        name: agent.name,
        enabled: !agent.enabled,
      });
      setAgents(res.assistantAgents);
      props.onAgentsUpdated?.(res.assistantAgents);
      props.onCatalogUpdated?.();
    } catch (err) {
      props.onNotify?.((err as Error).message, "error");
    } finally {
      setBusyKey(null);
    }
  };

  const handleDeleteCustom = async (agent: AssistantSubagentView) => {
    setBusyKey(`del:${agent.id}`);
    try {
      const res = await deleteAssistantAgent(baseUrl, token, agent.id);
      setAgents(res.assistantAgents);
      props.onAgentsUpdated?.(res.assistantAgents);
      props.onCatalogUpdated?.();
      props.onNotify?.(L(`已删除自定义子智能体「${agent.name}」`, `Deleted subagent "${agent.name}"`), "info");
    } catch (err) {
      props.onNotify?.((err as Error).message, "error");
    } finally {
      setBusyKey(null);
    }
  };

  const handleSaveExternalCliConfig = async (
    cli: ExternalCliEntryView,
    next: { command: string; prompt: string | null },
  ): Promise<boolean> => {
    setBusyKey(`cli-cfg:${cli.runtimeId}`);
    try {
      const currentCmd = (cliOverrides[cli.runtimeId] ?? cli.command).trim();
      const nextCmd = next.command.trim();
      let probeAvailable: boolean | null = null;
      let probeDetail = "";
      if (nextCmd !== currentCmd) {
        const pathRes = await saveExternalCliOverrideApi(baseUrl, token, {
          runtimeId: cli.runtimeId,
          command: nextCmd,
        });
        probeAvailable = pathRes.probe.available;
        probeDetail = pathRes.probe.version || pathRes.command || pathRes.probe.error || "";
      }
      const promptRes = await saveAssistantPromptApi(baseUrl, token, {
        scope: "external-cli",
        runtimeId: cli.runtimeId,
        prompt: next.prompt,
      });
      if (promptRes.externalCliPrompts) setExternalCliPrompts(promptRes.externalCliPrompts);
      await loadCatalog({ refreshProbes: nextCmd !== currentCmd });
      props.onCatalogUpdated?.();
      props.onNotify?.(
        probeAvailable === false
          ? L(`已保存 ${cli.name} 配置，但暂未检测到可执行文件：${probeDetail}`, `Saved ${cli.name}, binary not detected: ${probeDetail}`)
          : L(`已保存 ${cli.name} 路径与提示词配置`, `Saved ${cli.name} config`),
        probeAvailable === false ? "warn" : "success",
      );
      return true;
    } catch (err) {
      props.onNotify?.((err as Error).message, "error");
      return false;
    } finally {
      setBusyKey(null);
    }
  };

  const handleProbeCli = async (cli: ExternalCliEntryView, commandOverride?: string): Promise<boolean> => {
    setBusyKey(`probe:${cli.runtimeId}`);
    try {
      const cmd = (commandOverride ?? cliOverrides[cli.runtimeId] ?? cli.command).trim();
      const res = await probeExternalCliApi(baseUrl, token, { runtimeId: cli.runtimeId, command: cmd });
      await loadCatalog({ refreshProbes: true });
      props.onNotify?.(
        res.probe.available
          ? L(`${cli.name} 探针通过：${res.probe.version || res.command}`, `${cli.name} OK: ${res.probe.version || res.command}`)
          : L(`${cli.name} 未就绪：${res.probe.error || "not found"}`, `${cli.name} unavailable: ${res.probe.error || "not found"}`),
        res.probe.available ? "success" : "warn",
      );
      return Boolean(res.probe.available);
    } catch (err) {
      props.onNotify?.((err as Error).message, "error");
      return false;
    } finally {
      setBusyKey(null);
    }
  };

  const handleCompactNow = async (opts: { customSummary?: string; reset?: boolean } = {}): Promise<boolean> => {
    if (!activeGraphId || !activeThreadId) return false;
    setBusyKey("ctx-compact");
    try {
      const res = await compactAssistantContext(baseUrl, token, {
        graphId: activeGraphId,
        threadId: activeThreadId,
        ...opts,
      });
      setCtxOverview(res.context);
      props.onNotify?.(
        opts.reset
          ? L("已清空滚动摘要", "Cleared rolling summary")
          : opts.customSummary !== undefined
            ? L("已保存手动编辑的上下文摘要", "Saved edited context summary")
            : L("已完成历史上下文压缩", "Compacted conversation context"),
        "success",
      );
      return true;
    } catch (err) {
      props.onNotify?.((err as Error).message, "error");
      return false;
    } finally {
      setBusyKey(null);
    }
  };

  const handleSaveContextSettings = async (settings: {
    keepRecentMessages: number;
    autoCompactThreshold: number;
  }): Promise<boolean> => {
    if (!activeGraphId || !activeThreadId) return false;
    setBusyKey("ctx-settings");
    try {
      const res = await updateAssistantContextConfig(baseUrl, token, {
        graphId: activeGraphId,
        threadId: activeThreadId,
        contextSettings: settings,
      });
      setCtxOverview(res.context);
      props.onNotify?.(L("已保存上下文窗口设置", "Saved context retention settings"), "success");
      return true;
    } catch (err) {
      props.onNotify?.((err as Error).message, "error");
      return false;
    } finally {
      setBusyKey(null);
    }
  };

  const handleAddPinned = async (item: AssistantPinnedContextView): Promise<boolean> => {
    if (!activeGraphId || !activeThreadId || !ctxOverview) return false;
    setBusyKey("ctx-pin");
    try {
      const next = [...ctxOverview.pinnedContext.filter((p) => p.id !== item.id), item];
      const res = await updateAssistantContextConfig(baseUrl, token, {
        graphId: activeGraphId,
        threadId: activeThreadId,
        pinnedContext: next,
      });
      setCtxOverview(res.context);
      props.onNotify?.(L(`已钉选「${item.label}」`, `Pinned "${item.label}"`), "success");
      return true;
    } catch (err) {
      props.onNotify?.((err as Error).message, "error");
      return false;
    } finally {
      setBusyKey(null);
    }
  };

  const handleRemovePinned = async (id: string): Promise<boolean> => {
    if (!activeGraphId || !activeThreadId || !ctxOverview) return false;
    setBusyKey(`unpin:${id}`);
    try {
      const next = ctxOverview.pinnedContext.filter((p) => p.id !== id);
      const res = await updateAssistantContextConfig(baseUrl, token, {
        graphId: activeGraphId,
        threadId: activeThreadId,
        pinnedContext: next,
      });
      setCtxOverview(res.context);
      return true;
    } catch (err) {
      props.onNotify?.((err as Error).message, "error");
      return false;
    } finally {
      setBusyKey(null);
    }
  };

  const handleSaveMainPrompt = async (prompt: string | null): Promise<boolean> => {
    setBusyKey("save-main-prompt");
    try {
      const res = await saveAssistantPromptApi(baseUrl, token, { scope: "main", prompt });
      if (res.mainAssistantPrompt) setMainPrompt(res.mainAssistantPrompt);
      if (activeGraphId && activeThreadId) void loadContext();
      props.onNotify?.(
        prompt === null
          ? L("已恢复主助手默认系统提示词", "Restored default main assistant prompt")
          : L("已保存主助手系统提示词", "Saved main assistant system prompt"),
        "success",
      );
      return true;
    } catch (err) {
      props.onNotify?.((err as Error).message, "error");
      return false;
    } finally {
      setBusyKey(null);
    }
  };

  const handleResetBuiltinAgent = async (agent: AssistantSubagentView): Promise<AssistantSubagentView | null> => {
    setBusyKey(`reset:${agent.id}`);
    try {
      const res = await upsertAssistantAgent(baseUrl, token, {
        id: agent.id,
        name: agent.name,
        resetBuiltin: true,
      });
      setAgents(res.assistantAgents);
      props.onAgentsUpdated?.(res.assistantAgents);
      props.onCatalogUpdated?.();
      props.onNotify?.(L(`已恢复「${agent.name}」内置默认提示词`, `Restored default prompt for "${agent.name}"`), "success");
      return res.agent;
    } catch (err) {
      props.onNotify?.((err as Error).message, "error");
      return null;
    } finally {
      setBusyKey(null);
    }
  };

  const handleSaveThreadPrompt = async (prompt: string | null): Promise<boolean> => {
    if (!activeGraphId || !activeThreadId) return false;
    setBusyKey("ctx-thread-prompt");
    try {
      const res = await updateAssistantContextConfig(baseUrl, token, {
        graphId: activeGraphId,
        threadId: activeThreadId,
        customSystemPrompt: prompt,
      });
      setCtxOverview(res.context);
      props.onNotify?.(
        prompt?.trim()
          ? L("已保存当前会话专属提示词", "Saved thread custom prompt")
          : L("已清空当前会话专属提示词", "Cleared thread custom prompt"),
        "success",
      );
      return true;
    } catch (err) {
      props.onNotify?.((err as Error).message, "error");
      return false;
    } finally {
      setBusyKey(null);
    }
  };

  const handleAbortRun = async (runId: string) => {
    setBusyKey(`abort:${runId}`);
    try {
      await abortSubagentRun(baseUrl, token, runId);
      await loadCatalog();
      props.onNotify?.(L("已发送中止指令", "Abort requested"), "info");
    } catch (err) {
      props.onNotify?.((err as Error).message, "error");
    } finally {
      setBusyKey(null);
    }
  };

  const handleCopyText = useCallback(
    (text: string) => {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(text).then(
          () => props.onNotify?.(L("已复制到剪贴板", "Copied to clipboard"), "success"),
          () => props.onNotify?.(L("复制失败，请手动选中复制", "Copy failed"), "warn"),
        );
      }
    },
    [L, props],
  );

  return (
    <div className="assistant-control-panel" data-testid="assistant-control-panel">
      <header className="assistant-head assistant-head-compact">
        <div className="assistant-title">{props.dockSwitcher}</div>
        <div className="assistant-head-actions">
          <button
            type="button"
            className="icon-btn lite"
            title={L("刷新状态", "Refresh")}
            onClick={() => {
              void loadCatalog({ refreshProbes: true });
              if (subTab === "context") void loadContext();
            }}
          >
            <UiIcon name="refresh" size={14} />
          </button>
          {props.onClose && (
            <button type="button" className="icon-btn lite" title={L("关闭右侧栏", "Close panel")} onClick={props.onClose}>
              <IconClose size={15} />
            </button>
          )}
        </div>
      </header>

      <div className="assistant-ctrl-subtabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={subTab === "subagents"}
          className={`assistant-ctrl-subtab ${subTab === "subagents" ? "is-active" : ""}`}
          data-testid="assistant-ctrl-tab-subagents"
          onClick={() => setSubTab("subagents")}
        >
          <UiIcon name="robot" size={12} />
          <span>{L("智能体", "Agents")}</span>
          <span className="assistant-ctrl-count mono">{agents.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === "context"}
          className={`assistant-ctrl-subtab ${subTab === "context" ? "is-active" : ""}`}
          data-testid="assistant-ctrl-tab-context"
          onClick={() => setSubTab("context")}
        >
          <UiIcon name="layers" size={12} />
          <span>{L("上下文与提示词", "Context & Prompts")}</span>
        </button>
      </div>

      <div className="assistant-ctrl-body">
        {subTab === "subagents" ? (
          <AssistantSubagentsTab
            L={L}
            loading={loading}
            agents={agents}
            externalClis={externalClis}
            runs={runs}
            mainPrompt={mainPrompt}
            externalCliPrompts={externalCliPrompts}
            cliOverrides={cliOverrides}
            modelSelectOptions={modelSelectOptions}
            busyKey={busyKey}
            onSaveMainPrompt={handleSaveMainPrompt}
            onSaveExternalCliConfig={handleSaveExternalCliConfig}
            onProbeCli={handleProbeCli}
            onSaveAgent={handleSaveAgent}
            onResetBuiltin={handleResetBuiltinAgent}
            onQuickModelChange={(a, v) => void handleQuickModelChange(a, v)}
            onToggleEnabled={(a) => void handleToggleEnabled(a)}
            onDeleteCustom={(a) => void handleDeleteCustom(a)}
            onAbortRun={(id) => void handleAbortRun(id)}
            onOpenFile={props.onOpenFile}
          />
        ) : (
          <AssistantContextTab
            L={L}
            activeGraphId={activeGraphId}
            activeGraphName={activeGraphName}
            activeThreadId={activeThreadId}
            loading={ctxLoading}
            overview={ctxOverview}
            mainPrompt={mainPrompt}
            busyKey={busyKey}
            onSaveMainPrompt={handleSaveMainPrompt}
            onSaveThreadPrompt={handleSaveThreadPrompt}
            onCompact={handleCompactNow}
            onSaveSettings={handleSaveContextSettings}
            onAddPinned={handleAddPinned}
            onRemovePinned={handleRemovePinned}
            onCopyText={handleCopyText}
          />
        )}
      </div>
    </div>
  );
}
