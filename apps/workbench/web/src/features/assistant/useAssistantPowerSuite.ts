/**
 * Wave E · AI 助手高阶能力状态管理 Hook（斜杠命令目录、`/goal` 实时清单、文件回滚点与 `/compact`/`/mission` 客户端直通）。
 */
import { useCallback, useEffect, useState } from "react";
import type { DaemonTransport } from "../../api/transport.ts";
import { editorBufferStore } from "../workbench-dock/editor-buffer-store.ts";
import {
  compactAssistantContext,
  controlAssistantGoal,
  deleteCustomAssistantCommand,
  fetchAssistantCheckpoints,
  fetchAssistantCommands,
  fetchAssistantGoal,
  revertAssistantCheckpoint,
  saveCustomAssistantCommand,
  type AssistantGoalView,
  type FileCheckpointView,
  type SlashCommandView,
} from "./assistant-agents-api.ts";
import { DEFAULT_CLIENT_SLASH_COMMANDS, parseClientSlashAction } from "./assistant-slash-logic.ts";

export interface UseAssistantPowerSuiteOptions {
  baseUrl: string;
  connected: boolean;
  authToken?: string;
  graphId: string;
  hasActiveGraph: boolean;
  activeBranchId?: string;
  threadId: string | null;
  streaming: boolean;
  input: string;
  setInput: (next: string) => void;
  sendToAssistant: (raw?: string) => Promise<void>;
  transport: DaemonTransport;
  L: (zh: string, en: string) => string;
  notify: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
  onOpenMissionRoom?: () => void;
  onRefreshAfterMutation?: () => void;
}

export function useAssistantPowerSuite(opts: UseAssistantPowerSuiteOptions) {
  const { baseUrl, connected, authToken, graphId, hasActiveGraph, activeBranchId, threadId, streaming, L, notify } = opts;

  const [slashCommands, setSlashCommands] = useState<SlashCommandView[]>([...DEFAULT_CLIENT_SLASH_COMMANDS]);
  const [goal, setGoal] = useState<AssistantGoalView | null>(null);
  const [checkpoints, setCheckpoints] = useState<FileCheckpointView[]>([]);
  const [checkpointPanelOpen, setCheckpointPanelOpen] = useState(false);
  const [customSlashModalOpen, setCustomSlashModalOpen] = useState(false);
  const [editingSlashCommand, setEditingSlashCommand] = useState<SlashCommandView | null>(null);
  const [customSlashModalTab, setCustomSlashModalTab] = useState<"edit" | "source">("edit");
  const [savingSlash, setSavingSlash] = useState(false);
  const [deletingSlash, setDeletingSlash] = useState(false);
  const [revertingCheckpointId, setRevertingCheckpointId] = useState<string | null>(null);

  const openCustomSlashModal = useCallback((cmd: SlashCommandView | null = null, tab: "edit" | "source" = "edit") => {
    setEditingSlashCommand(cmd);
    setCustomSlashModalTab(cmd ? tab : "edit");
    setCustomSlashModalOpen(true);
  }, []);

  const closeCustomSlashModal = useCallback(() => {
    setCustomSlashModalOpen(false);
    setEditingSlashCommand(null);
  }, []);

  const refreshCommands = useCallback(() => {
    if (!connected || !baseUrl) return;
    void fetchAssistantCommands(baseUrl, authToken)
      .then((res) => {
        if (Array.isArray(res.commands) && res.commands.length > 0) setSlashCommands(res.commands);
      })
      .catch(() => undefined);
  }, [authToken, baseUrl, connected]);

  const refreshGoal = useCallback(() => {
    if (!connected || !baseUrl || !graphId || !threadId) {
      setGoal(null);
      return;
    }
    void fetchAssistantGoal(baseUrl, authToken, graphId, threadId)
      .then((res) => setGoal(res.goal ?? null))
      .catch(() => undefined);
  }, [authToken, baseUrl, connected, graphId, threadId]);

  const refreshCheckpoints = useCallback(() => {
    if (!connected || !baseUrl) return;
    void fetchAssistantCheckpoints(baseUrl, authToken, 20)
      .then((res) => setCheckpoints(res.checkpoints ?? []))
      .catch(() => undefined);
  }, [authToken, baseUrl, connected]);

  useEffect(() => {
    refreshCommands();
    refreshCheckpoints();
  }, [refreshCheckpoints, refreshCommands]);

  useEffect(() => {
    refreshGoal();
    if (!streaming) {
      refreshCheckpoints();
      return;
    }
    const timer = window.setInterval(() => {
      refreshGoal();
      refreshCheckpoints();
    }, 2000);
    return () => window.clearInterval(timer);
  }, [refreshCheckpoints, refreshGoal, streaming]);

  const handleGoalControl = useCallback(
    async (action: "pause" | "resume" | "stop" | "clear" | "approve" | "wake") => {
      if (!baseUrl || !graphId || !threadId) return;
      try {
        const res = await controlAssistantGoal(baseUrl, authToken, { graphId, threadId, action });
        setGoal(res.goal ?? null);
        if (action === "wake") {
          notify(
            res.woke
              ? L("已手动唤醒监听中的 AI 助手，正在继续推进", "Woke waiting AI Assistant")
              : L("当前没有处于等待态的监听任务", "No active wait hooks to wake"),
            "info",
          );
          return;
        }
        if (action === "stop" || action === "pause") {
          void opts.transport.rpc("assistant.abort_turn", { threadId }).catch(() => undefined);
        }
      } catch (err) {
        notify(L(`操作目标失败：${(err as Error).message}`, `Goal control failed: ${(err as Error).message}`), "warn");
      }
    },
    [authToken, baseUrl, graphId, L, notify, opts.transport, threadId],
  );

  const handleApprovePlan = useCallback(
    async (cur: AssistantGoalView) => {
      if (baseUrl && graphId && threadId) {
        try {
          const res = await controlAssistantGoal(baseUrl, authToken, { graphId, threadId, action: "approve" });
          if (res.goal) setGoal(res.goal);
        } catch (err) {
          console.debug("[useAssistantPowerSuite] approve plan state sync failed:", err);
        }
      }
      const planOutline =
        cur.plans && cur.plans.length > 0
          ? `（已确认阶段规划：${cur.plans
              .map((p, i) => `P${i + 1} ${p.title}[${p.steps.map((s) => s.title).join("/")}]`)
              .join("；")}）`
          : cur.steps.length > 0
            ? `（已确认步骤：${cur.steps.map((s, i) => `${i + 1}. ${s.title}`).join("；")}）`
            : "";
      void opts.sendToAssistant(`/goal 按三级规划（Goal → Plan → Step）推进并验证：${cur.objective}${planOutline}`);
    },
    [authToken, baseUrl, graphId, opts, threadId],
  );

  const handleRevisePlan = useCallback(
    (cur: AssistantGoalView) => {
      const brief = cur.objective.length > 48 ? `${cur.objective.slice(0, 48)}…` : cur.objective;
      opts.setInput(`/plan 修订方案（${brief}）：`);
    },
    [opts],
  );

  const handleContinueGoal = useCallback(
    (cur: AssistantGoalView) => {
      const remaining = cur.steps.filter((s) => s.status !== "done" && s.status !== "skipped").map((s) => s.title).join("；");
      const prompt = remaining
        ? `/goal 继续完成以下未完成目标：${cur.objective}（待完成：${remaining}）`
        : `/goal 继续推进并验收目标：${cur.objective}`;
      void opts.sendToAssistant(prompt);
    },
    [opts],
  );

  const handleEscalateMission = useCallback(
    async (objective: string) => {
      const cleanObj = objective.trim();
      if (!cleanObj) {
        notify(L("请在 /mission 后填写目标描述，例如：/mission 重构配置中心并补齐测试", "Enter an objective after /mission"), "info");
        return;
      }
      if (!hasActiveGraph) {
        notify(
          L("指挥部多步治理单需要打开一条产线；无产线项目请改用 /goal 直接长程推进。", "Mission Room orders require an open pipeline; use /goal in workspace-only mode."),
          "warn",
        );
        return;
      }
      try {
        let effectiveThreadId = threadId?.trim() || "";
        if (!effectiveThreadId) {
          const created = await opts.transport.rpc<{ threadId: string }>("assistant.create_thread", {
            graphId,
            title: cleanObj.slice(0, 48),
          });
          effectiveThreadId = created.threadId;
        }
        const res = await opts.transport.rpc<{ orderId: string }>("governance.start", {
          rootGraphId: graphId,
          branchId: activeBranchId || "main",
          threadId: effectiveThreadId,
          objective: cleanObj,
          criteria: [{ id: "deliver", text: cleanObj }],
          mode: "proposal",
          policy: {
            allowedPrefabIds: ["builtin:engineer", "builtin:inspector", "builtin:script-test"],
            allowCreation: true,
            allowDelegation: true,
            humanFinalReview: true,
          },
          idempotencyKey: `slash-mission:${Date.now().toString(36)}`,
        });
        notify(L(`已升格为指挥部治理单（${res.orderId}），正在打开 Mission Room`, `Escalated to Mission Room order (${res.orderId})`), "success");
        opts.onOpenMissionRoom?.();
      } catch (err) {
        notify(L(`创建指挥部任务失败：${(err as Error).message}`, `Failed to start mission: ${(err as Error).message}`), "error");
      }
    },
    [activeBranchId, graphId, hasActiveGraph, L, notify, opts, threadId],
  );

  const handleRevertCheckpoint = useCallback(
    async (checkpointId: string) => {
      if (!baseUrl) return;
      setRevertingCheckpointId(checkpointId);
      try {
        const res = await revertAssistantCheckpoint(baseUrl, authToken, checkpointId);
        setCheckpoints(res.checkpoints ?? []);
        editorBufferStore.notifyFilesChanged([...res.restoredFiles, ...res.deletedFiles]);
        opts.onRefreshAfterMutation?.();
        const total = res.restoredFiles.length + res.deletedFiles.length;
        notify(
          L(`已一键撤回 ${total} 个文件改动（恢复 ${res.restoredFiles.length}、移除新建 ${res.deletedFiles.length}）`, `Reverted ${total} file(s)`),
          "success",
        );
      } catch (err) {
        notify(L(`撤回失败：${(err as Error).message}`, `Revert failed: ${(err as Error).message}`), "error");
      } finally {
        setRevertingCheckpointId(null);
      }
    },
    [authToken, baseUrl, L, notify, opts],
  );

  const handleSaveCustomSlash = useCallback(
    async (payload: {
      name: string;
      scope: "workspace" | "user";
      descriptionZh: string;
      argumentHint?: string;
      mode: "prompt" | "goal" | "plan";
      maxRounds?: number;
      body: string;
      previous?: { name: string; scope: "workspace" | "user" };
    }) => {
      if (!baseUrl) throw new Error(L("未连接到本地 Daemon", "Not connected to Daemon"));
      setSavingSlash(true);
      try {
        const { previous, ...saveInput } = payload;
        const res = await saveCustomAssistantCommand(baseUrl, authToken, saveInput);
        let nextCommands = res.commands;
        if (
          previous &&
          (previous.name.toLowerCase() !== res.command.name.toLowerCase() || previous.scope !== res.command.source)
        ) {
          const removed = await deleteCustomAssistantCommand(baseUrl, authToken, previous.name, previous.scope);
          if (Array.isArray(removed.commands)) nextCommands = removed.commands;
        }
        if (Array.isArray(nextCommands)) setSlashCommands(nextCommands);
        notify(
          previous
            ? L(`已更新自定义技能 /${res.command.name}`, `Updated custom skill /${res.command.name}`)
            : L(`已保存自定义技能 /${res.command.name}，在输入框敲 / 即可使用`, `Saved custom skill /${res.command.name}`),
          "success",
        );
      } finally {
        setSavingSlash(false);
      }
    },
    [authToken, baseUrl, L, notify],
  );

  const handleDeleteCustomSlash = useCallback(
    async (cmd: SlashCommandView) => {
      if (!baseUrl || cmd.source === "builtin") return;
      setDeletingSlash(true);
      try {
        const res = await deleteCustomAssistantCommand(baseUrl, authToken, cmd.name, cmd.source);
        if (Array.isArray(res.commands)) setSlashCommands(res.commands);
        setEditingSlashCommand((cur) => (cur?.id === cmd.id ? null : cur));
        notify(L(`已删除自定义技能 /${cmd.name}`, `Deleted custom skill /${cmd.name}`), "info");
      } catch (err) {
        notify(L(`删除技能失败：${(err as Error).message}`, `Failed to delete skill: ${(err as Error).message}`), "error");
      } finally {
        setDeletingSlash(false);
      }
    },
    [authToken, baseUrl, L, notify],
  );

  const handleSmartSend = useCallback(
    async (raw?: string): Promise<void> => {
      const candidate = (raw ?? opts.input).trim();
      const clientAct = parseClientSlashAction(candidate);
      if (clientAct) {
        if (raw === undefined) opts.setInput("");
        if (clientAct.kind === "checkpoint") {
          setCheckpointPanelOpen(true);
          refreshCheckpoints();
          return;
        }
        if (clientAct.kind === "compact") {
          if (!baseUrl || !threadId) {
            notify(L("当前尚无活跃会话可压缩", "No active thread to compact"), "info");
            return;
          }
          try {
            const res = await compactAssistantContext(baseUrl, authToken, {
              graphId,
              threadId,
              ...(clientAct.customSummary ? { customSummary: clientAct.customSummary } : {}),
            });
            notify(
              L(`已完成上下文压缩（当前估算 ~${res.context.tokens.total} tok）`, `Context compacted (~${res.context.tokens.total} tok)`),
              "success",
            );
          } catch (err) {
            notify(L(`压缩失败：${(err as Error).message}`, `Compact failed: ${(err as Error).message}`), "warn");
          }
          return;
        }
        if (clientAct.kind === "mission") {
          await handleEscalateMission(clientAct.objective);
          return;
        }
      }
      await opts.sendToAssistant(raw);
    },
    [authToken, baseUrl, graphId, handleEscalateMission, L, notify, opts, refreshCheckpoints, threadId],
  );

  return {
    slashCommands,
    goal,
    checkpoints,
    checkpointPanelOpen,
    setCheckpointPanelOpen,
    customSlashModalOpen,
    setCustomSlashModalOpen,
    editingSlashCommand,
    customSlashModalTab,
    openCustomSlashModal,
    closeCustomSlashModal,
    savingSlash,
    deletingSlash,
    revertingCheckpointId,
    refreshCommands,
    refreshGoal,
    refreshCheckpoints,
    handleGoalControl,
    handleContinueGoal,
    handleApprovePlan,
    handleRevisePlan,
    handleEscalateMission,
    handleRevertCheckpoint,
    handleSaveCustomSlash,
    handleDeleteCustomSlash,
    handleSmartSend,
  };
}
