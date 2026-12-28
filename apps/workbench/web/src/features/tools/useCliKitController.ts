/**
 * U08 · useCliKitController —— 应用 CLI 套件目录 CRUD、宿主应用发现与助手协作封装向导钩子。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import type { DaemonTransport } from "../../api/transport.ts";
import type { CliToolCommandSpec, CliToolKitConfig } from "../../types.ts";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import {
  buildCliAssistantPrefillPrompt,
  formatCliSubcommandLines,
  groupCliKitsByCategory,
  parseCliSubcommandLines,
  type ToolsSourceTab,
} from "../../lib/cli-tools-helper.ts";
import {
  formatMcpArgs,
  splitMcpArgs,
  type CliAssistFormState,
  type CliFormState,
  type HostDiscoverableAppItem,
} from "./tools-helpers.ts";

export interface UseCliKitControllerOptions {
  transport: DaemonTransport;
  locale: LocaleId;
  sourceTab: ToolsSourceTab;
  setSourceTab: (tab: ToolsSourceTab) => void;
  cliKits: CliToolKitConfig[];
  selectedCliKitId: string | null;
  setSelectedCliKitId: (id: string | null) => void;
  setBusyId: (id: string | null) => void;
  load: () => Promise<void>;
  emitToolsChanged: () => void;
  onNotify?: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
  onOpenAssistant?: (prefill?: string) => void;
}

export function useCliKitController({
  transport,
  locale,
  sourceTab,
  setSourceTab,
  cliKits,
  selectedCliKitId,
  setSelectedCliKitId,
  setBusyId,
  load,
  emitToolsChanged,
  onNotify,
  onOpenAssistant,
}: UseCliKitControllerOptions) {
  const [cliAddMode, setCliAddMode] = useState<"assistant" | "manual">("assistant");
  const [cliEditingId, setCliEditingId] = useState<string | null>(null);
  const [cliFormError, setCliFormError] = useState<string | null>(null);
  const [cliForm, setCliForm] = useState<CliFormState>({
    id: "",
    name: "",
    category: "",
    command: "",
    baseArgsText: "",
    appPath: "",
    jsonFlag: "",
    forbiddenArgsText: "",
    commandsText: "",
    skillPrompt: "",
    description: "",
    allowFreeArgs: true,
  });
  const [cliAssistForm, setCliAssistForm] = useState<CliAssistFormState>({
    appName: "",
    appPath: "",
    commandHint: "",
    category: "",
    goal: "cli_anything_wrap",
    extraNotes: "",
  });
  const [discoveredApps, setDiscoveredApps] = useState<HostDiscoverableAppItem[]>([]);
  const [discoveringApps, setDiscoveringApps] = useState(false);
  const [appFilter, setAppFilter] = useState("");
  const data = { cliToolKits: cliKits };

  const discoverLocalApps = useCallback(async (): Promise<void> => {
    setDiscoveringApps(true);
    try {
      const res = await transport.rpc<{ apps?: Array<Record<string, unknown>> }>("app_specialist.discover_apps", {});
      const normalized: HostDiscoverableAppItem[] = Array.isArray(res?.apps)
        ? res.apps
            .map((raw): HostDiscoverableAppItem | null => {
              if (!raw || typeof raw !== "object") return null;
              const name = String(raw.name ?? raw.displayName ?? raw.processName ?? raw.id ?? "").trim();
              const id = String(raw.id ?? raw.appId ?? name).trim();
              if (!name || !id) return null;
              return {
                id,
                name,
                launchTarget: typeof raw.launchTarget === "string" ? raw.launchTarget : undefined,
                exePath: typeof raw.exePath === "string" ? raw.exePath : undefined,
                processName:
                  typeof raw.processName === "string"
                    ? raw.processName
                    : typeof raw.processHint === "string"
                      ? raw.processHint
                      : undefined,
                windowTitle: typeof raw.windowTitle === "string" ? raw.windowTitle : undefined,
                source: typeof raw.source === "string" ? raw.source : undefined,
                isRunning: Boolean(raw.isRunning ?? raw.running),
              };
            })
            .filter((item): item is HostDiscoverableAppItem => item !== null)
        : [];
      setDiscoveredApps(normalized);
    } catch {
      setDiscoveredApps([]);
    } finally {
      setDiscoveringApps(false);
    }
  }, [transport]);

  useEffect(() => {
    if (sourceTab === "cli" && cliAddMode === "assistant" && discoveredApps.length === 0) {
      void discoverLocalApps();
    }
  }, [sourceTab, cliAddMode, discoveredApps.length, discoverLocalApps]);

  const resetCliForm = (): void => {
    setCliEditingId(null);
    setCliFormError(null);
    setCliForm({
      id: "",
      name: "",
      category: "",
      command: "",
      baseArgsText: "",
      appPath: "",
      jsonFlag: "",
      forbiddenArgsText: "",
      commandsText: "",
      skillPrompt: "",
      description: "",
      allowFreeArgs: true,
    });
  };

  const startEditCliKit = (kit: CliToolKitConfig): void => {
    setSourceTab("cli");
    setCliEditingId(kit.id);
    setCliAddMode("manual");
    setCliFormError(null);
    setCliForm({
      id: kit.id,
      name: kit.name,
      category: kit.category ?? "",
      command: kit.command,
      baseArgsText: (kit.baseArgs ?? [])
        .map((a) => (/\s/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a))
        .join(" "),
      appPath: kit.appPath ?? "",
      jsonFlag: kit.jsonFlag ?? "",
      forbiddenArgsText: (kit.forbiddenArgs ?? []).join(", "),
      commandsText: formatCliSubcommandLines(kit.commands),
      skillPrompt: kit.skillPrompt ?? "",
      description: kit.description ?? "",
      allowFreeArgs: kit.allowFreeArgs !== false,
    });
  };

  const submitCliKit = async (): Promise<void> => {
    const trimmedName = cliForm.name.trim();
    const trimmedCmd = cliForm.command.trim();
    if (!trimmedName) {
      const msg = pickLocale(locale, "请填写 CLI 套件名称（例如 Blender CLI / FFmpeg）", "Enter a CLI kit name");
      setCliFormError(msg);
      onNotify?.(msg, "warn");
      return;
    }
    if (!trimmedCmd) {
      const msg = pickLocale(locale, "请填写可执行命令或绝对路径（例如 ffmpeg / blender / cli-anything-gimp）", "Enter an executable command or path");
      setCliFormError(msg);
      onNotify?.(msg, "warn");
      return;
    }
    setCliFormError(null);
    setBusyId(cliEditingId ?? "cli-save");
    try {
      const baseArgs = splitMcpArgs(cliForm.baseArgsText);
      const forbiddenArgs = cliForm.forbiddenArgsText
        .split(/[,，\n]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const commands = parseCliSubcommandLines(cliForm.commandsText);
      const existing = cliEditingId ? (data.cliToolKits ?? []).find((k) => k.id === cliEditingId) : undefined;
      await transport.rpc("tools.upsert_cli", {
        id: cliEditingId ?? (cliForm.id.trim() || undefined),
        name: trimmedName,
        category: cliForm.category.trim() || undefined,
        command: trimmedCmd,
        baseArgs,
        appPath: cliForm.appPath.trim() || undefined,
        jsonFlag: cliForm.jsonFlag.trim() || undefined,
        forbiddenArgs,
        commands: commands.length > 0 ? commands : undefined,
        skillPrompt: cliForm.skillPrompt.trim() || undefined,
        description: cliForm.description.trim() || undefined,
        allowFreeArgs: cliForm.allowFreeArgs,
        source: existing?.source ?? "manual",
        enabled: existing ? existing.enabled : true,
      });
      const wasEditing = Boolean(cliEditingId);
      resetCliForm();
      await load();
      emitToolsChanged();
      onNotify?.(
        wasEditing
          ? pickLocale(locale, `已更新 CLI 套件「${trimmedName}」`, `Updated CLI kit "${trimmedName}"`)
          : pickLocale(locale, `已加入 CLI 应用套件「${trimmedName}」，可点击「测试并探测」或直接在节点挂载`, `Added CLI kit "${trimmedName}"`),
        "success",
      );
    } catch (err) {
      const msg = pickLocale(locale, `保存 CLI 套件失败：${(err as Error).message}`, `Failed to save CLI kit: ${(err as Error).message}`);
      setCliFormError(msg);
      onNotify?.(msg, "error");
    } finally {
      setBusyId(null);
    }
  };

  const toggleCliKit = async (kit: CliToolKitConfig): Promise<void> => {
    setBusyId(`cli:${kit.id}`);
    try {
      await transport.rpc("tools.toggle_cli", { id: kit.id, enabled: !kit.enabled });
      await load();
      emitToolsChanged();
    } catch (err) {
      onNotify?.(
        pickLocale(locale, `切换 CLI 套件状态失败：${(err as Error).message}`, `Toggle CLI kit failed: ${(err as Error).message}`),
        "error",
      );
    } finally {
      setBusyId(null);
    }
  };

  const testCliKit = async (kit: CliToolKitConfig): Promise<void> => {
    setBusyId(`cli:${kit.id}`);
    try {
      const res = await transport.rpc<{
        ok: boolean;
        version?: string;
        discoveredCommands?: CliToolCommandSpec[];
        durationMs: number;
        error?: string;
      }>("tools.test_cli", { id: kit.id, timeoutMs: 10_000 });
      await load();
      emitToolsChanged();
      if (res.ok) {
        const count = res.discoveredCommands?.length ?? 0;
        onNotify?.(
          pickLocale(
            locale,
            `「${kit.name}」CLI 探测通过${res.version ? `（${res.version}）` : ""}，发现 ${count} 个子命令（${res.durationMs}ms）`,
            `"${kit.name}" CLI verified — discovered ${count} subcommand(s) (${res.durationMs}ms)`,
          ),
          "success",
        );
      } else {
        onNotify?.(
          pickLocale(
            locale,
            `「${kit.name}」CLI 探测失败：${res.error ?? "未知错误"}`,
            `"${kit.name}" CLI probe failed: ${res.error ?? "Unknown error"}`,
          ),
          "warn",
        );
      }
    } catch (err) {
      onNotify?.(
        pickLocale(locale, `CLI 探测异常：${(err as Error).message}`, `CLI probe error: ${(err as Error).message}`),
        "error",
      );
    } finally {
      setBusyId(null);
    }
  };

  const removeCliKit = async (kit: CliToolKitConfig): Promise<void> => {
    setBusyId(`cli:${kit.id}`);
    try {
      await transport.rpc("tools.remove_cli", { id: kit.id });
      await load();
      emitToolsChanged();
      onNotify?.(pickLocale(locale, `已移除 CLI 套件「${kit.name}」`, `Removed CLI kit "${kit.name}"`), "info");
    } catch (err) {
      onNotify?.(
        pickLocale(locale, `移除 CLI 套件失败：${(err as Error).message}`, `Remove CLI kit failed: ${(err as Error).message}`),
        "error",
      );
    } finally {
      setBusyId(null);
    }
  };

  const handoffCliToAssistant = (input?: {
    existingKit?: CliToolKitConfig;
  }): void => {
    if (!input?.existingKit && !cliAssistForm.appName.trim()) {
      const msg = pickLocale(locale, "请先选择或输入需要接入 CLI 的应用名称", "Select or enter the target application name first");
      setCliFormError(msg);
      onNotify?.(msg, "warn");
      return;
    }
    setCliFormError(null);
    const prefill = input?.existingKit
      ? buildCliAssistantPrefillPrompt(
          {
            appName: input.existingKit.name,
            goal: "optimize_existing",
            existingKit: input.existingKit,
          },
          locale,
        )
      : buildCliAssistantPrefillPrompt(
          {
            appName: cliAssistForm.appName,
            appPath: cliAssistForm.appPath,
            commandHint: cliAssistForm.commandHint,
            category: cliAssistForm.category,
            goal: cliAssistForm.goal,
            extraNotes: cliAssistForm.extraNotes,
          },
          locale,
        );

    if (onOpenAssistant) {
      onOpenAssistant(prefill);
      onNotify?.(
        pickLocale(
          locale,
          `已跳转至应用助手并预填「${input?.existingKit?.name ?? cliAssistForm.appName.trim()}」的 CLI 协助任务`,
          `Opened Assistant with prefilled CLI task for "${input?.existingKit?.name ?? cliAssistForm.appName.trim()}"`,
        ),
        "info",
      );
    } else if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("calcite:open-assistant-prefill", { detail: { prefill } }));
    }
  };


  const groupedCliKits = useMemo(
    () => groupCliKitsByCategory(cliKits),
    [cliKits],
  );
  const filteredDiscoveredApps = useMemo(() => {
    const q = appFilter.trim().toLowerCase();
    if (!q) return discoveredApps;
    return discoveredApps.filter(
      (a) =>
        a.name.toLowerCase().includes(q) ||
        a.id.toLowerCase().includes(q) ||
        (a.exePath ?? "").toLowerCase().includes(q),
    );
  }, [discoveredApps, appFilter]);

  return {
    cliAddMode,
    setCliAddMode,
    cliEditingId,
    setCliEditingId,
    cliFormError,
    setCliFormError,
    cliForm,
    setCliForm,
    cliAssistForm,
    setCliAssistForm,
    discoveringApps,
    discoverLocalApps,
    appFilter,
    setAppFilter,
    filteredDiscoveredApps,
    groupedCliKits,
    resetCliForm,
    startEditCliKit,
    submitCliKit,
    toggleCliKit,
    testCliKit,
    removeCliKit,
    handoffCliToAssistant,
  };
}
