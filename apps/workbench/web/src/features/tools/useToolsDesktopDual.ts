/**
 * U08 · useToolsDesktopDual —— 桌面控制安全护栏与双通道工具元数据编辑器状态钩子。
 */
import { useCallback, useState, type Dispatch, type SetStateAction } from "react";
import type { DaemonTransport } from "../../api/transport.ts";
import type {
  CliToolCommandSpec,
  CliToolKitConfig,
  DesktopControlSettings,
  DesktopControlStatus,
  McpServerConfig,
  McpToolInfo,
} from "../../types.ts";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import {
  DEFAULT_DESKTOP_SETTINGS,
  localizeBuiltinTool,
  notifyMcpChanged,
  type BuiltinToolItem,
  type DualEditorTarget,
  type ToolsListResponse,
} from "./tools-helpers.ts";

export interface UseToolsDesktopDualOptions {
  transport: DaemonTransport;
  locale: LocaleId;
  load: () => Promise<void>;
  setData: Dispatch<SetStateAction<ToolsListResponse>>;
  setAddOpen: Dispatch<SetStateAction<boolean>>;
  setImportOpen: Dispatch<SetStateAction<boolean>>;
  setSelectedCliKitId: Dispatch<SetStateAction<string | null>>;
  emitToolsChanged: () => void;
  onNotify?: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
}

export function useToolsDesktopDual({
  transport,
  locale,
  load,
  setData,
  setAddOpen,
  setImportOpen,
  setSelectedCliKitId,
  emitToolsChanged,
  onNotify,
}: UseToolsDesktopDualOptions) {
  const [desktopDraft, setDesktopDraft] = useState<DesktopControlSettings>(DEFAULT_DESKTOP_SETTINGS);
  const [desktopStatus, setDesktopStatus] = useState<DesktopControlStatus | null>(null);
  const [desktopBusy, setDesktopBusy] = useState(false);
  const [dualEditor, setDualEditor] = useState<DualEditorTarget | null>(null);
  const [dualSaving, setDualSaving] = useState(false);

  const loadDesktopStatus = useCallback(async (): Promise<void> => {
    try {
      const st = await transport.rpc<DesktopControlStatus>("desktop.status", {});
      if (st && typeof st === "object") setDesktopStatus(st);
    } catch (err) {
      console.debug("[useToolsDesktopDual] desktop.status unavailable:", err);
    }
  }, [transport]);

  const saveDesktopSettings = useCallback(
    async (patch: Partial<DesktopControlSettings>, toastText?: string): Promise<void> => {
      setDesktopBusy(true);
      try {
        const updated = await transport.rpc<DesktopControlSettings>("tools.update_desktop_settings", patch);
        const nextSettings: DesktopControlSettings = {
          ...DEFAULT_DESKTOP_SETTINGS,
          ...desktopDraft,
          ...patch,
          ...(updated && typeof updated === "object" ? updated : {}),
        };
        setDesktopDraft(nextSettings);
        setData((prev) => ({ ...prev, desktopControl: nextSettings }));
        notifyMcpChanged();
        void loadDesktopStatus();
        if (toastText) onNotify?.(toastText, "success");
      } catch (err) {
        onNotify?.(
          pickLocale(locale, `保存桌面护栏失败：${(err as Error).message}`, `Failed to save desktop guardrails: ${(err as Error).message}`),
          "error",
        );
      } finally {
        setDesktopBusy(false);
      }
    },
    [transport, desktopDraft, loadDesktopStatus, locale, onNotify],
  );

  const triggerEmergencyStop = useCallback(async (): Promise<void> => {
    setDesktopBusy(true);
    try {
      const [rpcRes] = await Promise.allSettled([
        transport.rpc<DesktopControlStatus>("desktop.emergency_stop", {
          reason: pickLocale(locale, "用户在工具与 MCP 仓库手动触发立即急停", "Manual emergency stop triggered from Tools & MCP Repository"),
        }),
        window.calciteDesktop?.desktopEmergencyStop?.("settings-guardrails") ?? Promise.resolve(true),
      ]);
      const st = rpcRes.status === "fulfilled" ? rpcRes.value : null;
      setDesktopStatus((prev) => ({
        platform: prev?.platform ?? "",
        supported: prev?.supported ?? true,
        enabled: prev?.enabled ?? desktopDraft.enabled,
        killSwitchHint: prev?.killSwitchHint ?? desktopDraft.killSwitchHint ?? "Ctrl+Shift+Alt+X",
        ...(prev ?? {}),
        ...(st && typeof st === "object" ? st : {}),
        emergencyStopped: true,
      }));
      window.dispatchEvent(new CustomEvent("calcite:desktop-status-changed", { detail: { emergencyStopped: true } }));
      notifyMcpChanged();
      onNotify?.(
        pickLocale(locale, "已触发桌面控制立即急停，所有桌面自动化调用已熔断", "Desktop emergency stop triggered; all desktop automation calls halted"),
        "warn",
      );
    } catch (err) {
      onNotify?.(
        pickLocale(locale, `触发急停失败：${(err as Error).message}`, `Failed to trigger emergency stop: ${(err as Error).message}`),
        "error",
      );
    } finally {
      setDesktopBusy(false);
    }
  }, [transport, locale, onNotify, desktopDraft.enabled, desktopDraft.killSwitchHint]);

  const resetEmergencyStop = useCallback(async (): Promise<void> => {
    setDesktopBusy(true);
    try {
      const st = await transport.rpc<DesktopControlStatus>("desktop.reset_stop", {});
      const nextStopped =
        st && typeof st === "object" && "emergencyStopped" in st ? Boolean(st.emergencyStopped) : false;
      setDesktopStatus((prev) => ({
        platform: prev?.platform ?? "",
        supported: prev?.supported ?? true,
        enabled: prev?.enabled ?? desktopDraft.enabled,
        killSwitchHint: prev?.killSwitchHint ?? desktopDraft.killSwitchHint ?? "Ctrl+Shift+Alt+X",
        ...(prev ?? {}),
        ...(st && typeof st === "object" ? st : {}),
        emergencyStopped: nextStopped,
      }));
      window.dispatchEvent(new CustomEvent("calcite:desktop-status-changed", { detail: { emergencyStopped: nextStopped } }));
      notifyMcpChanged();
      onNotify?.(pickLocale(locale, "已恢复桌面操控就绪态", "Desktop control resumed"), "success");
    } catch (err) {
      onNotify?.(
        pickLocale(locale, `解除急停失败：${(err as Error).message}`, `Failed to clear emergency stop: ${(err as Error).message}`),
        "error",
      );
    } finally {
      setDesktopBusy(false);
    }
  }, [transport, locale, onNotify, desktopDraft.enabled, desktopDraft.killSwitchHint]);

  const openBuiltinDualEditor = (item: BuiltinToolItem): void => {
    if (dualEditor?.toolKey === item.id) {
      setDualEditor(null);
      return;
    }
    const toolDisplay = localizeBuiltinTool(item, locale);
    const defaultAiPrompt = item.aiPrompt ?? item.effectiveAiPrompt ?? item.description ?? "";
    setDualEditor({
      toolKey: item.id,
      sourceKind: "builtin",
      title: toolDisplay.name,
      builtinSummary: toolDisplay.summary,
      builtinNotes: toolDisplay.notes,
      defaultAiPrompt,
      humanNote: item.humanNote ?? "",
      aiPrompt: item.aiPromptOverride ?? defaultAiPrompt,
    });
  };

  const openMcpDualEditor = (srv: McpServerConfig, tool: McpToolInfo): void => {
    const toolKey = `mcp__${srv.id}__${tool.name}`;
    if (dualEditor?.toolKey === toolKey) {
      setDualEditor(null);
      return;
    }
    setAddOpen(false);
    setImportOpen(false);
    const defaultAiPrompt = tool.description ?? tool.name;
    setDualEditor({
      toolKey,
      sourceKind: "mcp",
      title: `${srv.name} / ${tool.name}`,
      serverId: srv.id,
      toolName: tool.name,
      builtinSummary: tool.description,
      defaultAiPrompt,
      humanNote: tool.humanNote ?? srv.toolOverrides?.[tool.name]?.humanNote ?? "",
      aiPrompt: tool.aiPromptOverride ?? srv.toolOverrides?.[tool.name]?.aiPrompt ?? defaultAiPrompt,
    });
  };

  const openCliDualEditor = (kit: CliToolKitConfig, cmd: CliToolCommandSpec): void => {
    const toolKey = `cli__${kit.id}__${cmd.name}`;
    if (dualEditor?.toolKey === toolKey) {
      setDualEditor(null);
      return;
    }
    setSelectedCliKitId(kit.id);
    const defaultAiPrompt = cmd.description ?? cmd.usage ?? `${kit.command} ${cmd.name}`;
    setDualEditor({
      toolKey,
      sourceKind: "cli",
      title: `${kit.name} / ${cmd.name}`,
      builtinSummary: cmd.description,
      defaultAiPrompt,
      humanNote: cmd.humanNote ?? kit.toolOverrides?.[cmd.name]?.humanNote ?? "",
      aiPrompt: cmd.aiPromptOverride ?? kit.toolOverrides?.[cmd.name]?.aiPrompt ?? defaultAiPrompt,
    });
  };

  const saveDualEditor = async (): Promise<void> => {
    if (!dualEditor) return;
    setDualSaving(true);
    try {
      const trimmedHuman = dualEditor.humanNote.trim();
      const trimmedAi = dualEditor.aiPrompt.trim();
      const effectiveOverrideAi = trimmedAi === dualEditor.defaultAiPrompt.trim() ? "" : trimmedAi;
      await transport.rpc("tools.update_metadata", {
        toolKey: dualEditor.toolKey,
        ...(dualEditor.serverId ? { serverId: dualEditor.serverId } : {}),
        ...(dualEditor.toolName ? { toolName: dualEditor.toolName } : {}),
        humanNote: trimmedHuman,
        aiPrompt: effectiveOverrideAi,
      });
      await load();
      notifyMcpChanged();
      onNotify?.(
        pickLocale(locale, "已保存双通道工具注释与 AI 提示词", "Saved tool annotation and AI prompt"),
        "success",
      );
    } catch (err) {
      onNotify?.(
        pickLocale(locale, `保存双通道配置失败：${(err as Error).message}`, `Failed to save tool metadata: ${(err as Error).message}`),
        "error",
      );
    } finally {
      setDualSaving(false);
    }
  };

  const resetDualEditorToDefault = async (): Promise<void> => {
    if (!dualEditor) return;
    setDualSaving(true);
    try {
      await transport.rpc("tools.update_metadata", {
        toolKey: dualEditor.toolKey,
        ...(dualEditor.serverId ? { serverId: dualEditor.serverId } : {}),
        ...(dualEditor.toolName ? { toolName: dualEditor.toolName } : {}),
        humanNote: "",
        aiPrompt: "",
      });
      setDualEditor((prev) =>
        prev ? { ...prev, humanNote: "", aiPrompt: prev.defaultAiPrompt } : null,
      );
      await load();
      notifyMcpChanged();
      onNotify?.(
        pickLocale(locale, "已恢复该工具的默认注释与 AI 提示词", "Reset tool annotation and AI prompt to defaults"),
        "info",
      );
    } catch (err) {
      onNotify?.(
        pickLocale(locale, `恢复默认失败：${(err as Error).message}`, `Failed to reset defaults: ${(err as Error).message}`),
        "error",
      );
    } finally {
      setDualSaving(false);
    }
  };


  return {
    desktopDraft,
    setDesktopDraft,
    desktopStatus,
    setDesktopStatus,
    desktopBusy,
    dualEditor,
    setDualEditor,
    dualSaving,
    loadDesktopStatus,
    saveDesktopSettings,
    triggerEmergencyStop,
    resetEmergencyStop,
    openBuiltinDualEditor,
    openMcpDualEditor,
    openCliDualEditor,
    saveDualEditor,
    resetDualEditorToDefault,
  };
}
