/**
 * 设置 →「习惯与快捷键」独立三栏工作区（严格复用 SettingsSubnavLayout）。
 *
 * 子页面（右置侧边栏导航）：
 * 1. `habits`（交互习惯与语言）：界面语言、滚轮模式、背格吸附、动效等级 + 面板尺寸重置 + 实时键鼠手势速查；
 * 2. `shortcuts`（快捷键管理）：可搜索/按作用域筛选的语义快捷键表 + 按键录制与同作用域冲突检测 + JSON 导入导出。
 */
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import {
  CALCITE_PREFS_CHANGED_EVENT,
  DEFAULT_PANEL_SIZES,
  readCanvasWheelMode,
  readPanelSizes,
  writePanelSizes,
  type CanvasWheelMode,
  type WorkbenchPanelSizes,
} from "../../lib/canvas-prefs.ts";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import {
  SHORTCUT_BY_ID,
  eventToCombo,
  findShortcutConflicts,
  formatComboLabel,
  formatComboTokens,
  isReservedCombo,
  useShortcutsRegistry,
  type ShortcutActionId,
  type ShortcutDefinition,
  type ShortcutScope,
} from "../../lib/shortcuts-registry.ts";
import { useConfirmDialog } from "../ConfirmAction.tsx";
import { UiIcon } from "../icons.tsx";
import { SettingsSubnavLayout, type SettingsSubnavItem } from "../SettingsSubnavLayout.tsx";
import { HabitsLanguageSection } from "./HabitsLanguageSection.tsx";
import "../../styles/habits-shortcuts.css";

export type HabitsShortcutsSubpage = "habits" | "shortcuts";

export interface HabitsShortcutsWorkspaceProps {
  initialSubpage?: HabitsShortcutsSubpage;
  onNotify: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
}

type ScopeFilter = "all" | ShortcutScope;

interface ConflictPromptState {
  actionId: ShortcutActionId;
  combo: string;
  conflicts: ShortcutDefinition[];
}

function KeycapSequence({ combo }: { combo: string }) {
  const tokens = formatComboTokens(combo);
  if (tokens.length === 0) return null;
  return (
    <span className="shortcuts-keycap-group">
      {tokens.map((tok, idx) => (
        <Fragment key={`${tok}-${idx}`}>
          {idx > 0 && <span className="shortcuts-kbd-sep">+</span>}
          <kbd className="shortcuts-kbd">{tok}</kbd>
        </Fragment>
      ))}
    </span>
  );
}

export function HabitsShortcutsWorkspace({ initialSubpage, onNotify }: HabitsShortcutsWorkspaceProps) {
  const [locale, setLocale] = useLocale();
  const L = useCallback((zh: string, en: string): string => pickLocale(locale, zh, en), [locale]);
  const confirmDialog = useConfirmDialog();

  const [subpage, setSubpage] = useState<HabitsShortcutsSubpage>(initialSubpage ?? "habits");
  const [wheelMode, setWheelMode] = useState<CanvasWheelMode>(() => readCanvasWheelMode());
  const [panelSizes, setPanelSizes] = useState<WorkbenchPanelSizes>(() => readPanelSizes());

  const [searchQuery, setSearchQuery] = useState("");
  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>("all");
  const [recordingActionId, setRecordingActionId] = useState<ShortcutActionId | null>(null);
  const [recorderMessage, setRecorderMessage] = useState<string | null>(null);
  const [conflictPrompt, setConflictPrompt] = useState<ConflictPromptState | null>(null);
  const [pasteImportOpen, setPasteImportOpen] = useState(false);
  const [pasteJsonDraft, setPasteJsonDraft] = useState("");
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const registry = useShortcutsRegistry();

  useEffect(() => {
    if (initialSubpage) setSubpage(initialSubpage);
  }, [initialSubpage]);

  useEffect(() => {
    const onTabEvent = (ev: Event): void => {
      const detail = (ev as CustomEvent<{ tab?: string; subpage?: string }>).detail;
      if (detail?.tab === "habits" && (detail.subpage === "habits" || detail.subpage === "shortcuts")) {
        setSubpage(detail.subpage);
      }
    };
    const onPrefsChanged = (): void => {
      setWheelMode(readCanvasWheelMode());
      setPanelSizes(readPanelSizes());
    };
    window.addEventListener("calcite:settings-tab", onTabEvent);
    window.addEventListener(CALCITE_PREFS_CHANGED_EVENT, onPrefsChanged);
    return () => {
      window.removeEventListener("calcite:settings-tab", onTabEvent);
      window.removeEventListener(CALCITE_PREFS_CHANGED_EVENT, onPrefsChanged);
    };
  }, []);

  // Capture-phase keybind recorder when rebinding an editable shortcut
  useEffect(() => {
    if (!recordingActionId) return;
    const onCaptureKey = (ev: KeyboardEvent): void => {
      if (ev.isComposing || ev.keyCode === 229) return;
      ev.preventDefault();
      ev.stopPropagation();
      ev.stopImmediatePropagation();

      const noMods = !ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.shiftKey;
      if (ev.key === "Escape" && noMods) {
        setRecordingActionId(null);
        setConflictPrompt(null);
        setRecorderMessage(null);
        return;
      }
      if (ev.key === "Backspace" && noMods) {
        registry.resetBinding(recordingActionId);
        const def = SHORTCUT_BY_ID[recordingActionId];
        setRecordingActionId(null);
        setConflictPrompt(null);
        setRecorderMessage(null);
        onNotify(L(`已恢复「${def.labelZh}」默认快捷键`, `Restored default shortcut for "${def.labelEn}"`), "info");
        return;
      }

      const captured = eventToCombo(ev);
      if (!captured) return;

      const targetDef = SHORTCUT_BY_ID[recordingActionId];
      if (isReservedCombo(captured, targetDef.scope)) {
        setConflictPrompt(null);
        setRecorderMessage(
          L(`系统/浏览器保留组合键 ${formatComboLabel(captured)} 不可绑定，请换用其他组合键。`, `System/browser reserved combo ${formatComboLabel(captured)} cannot be bound. Try another combo.`),
        );
        return;
      }

      const conflicts = findShortcutConflicts(recordingActionId, captured, registry.overrides);
      if (conflicts.length > 0) {
        if (conflicts.some((c) => !c.editable)) {
          setConflictPrompt(null);
          setRecorderMessage(
            L(`与固定按键「${conflicts[0]!.labelZh}」冲突，请改用其他组合键。`, `Conflicts with fixed shortcut "${conflicts[0]!.labelEn}". Choose another combo.`),
          );
          return;
        }
        setConflictPrompt({ actionId: recordingActionId, combo: captured, conflicts });
        setRecorderMessage(null);
        return;
      }

      const res = registry.setBinding(recordingActionId, captured);
      if (res.ok) {
        setRecordingActionId(null);
        setConflictPrompt(null);
        setRecorderMessage(null);
        onNotify(L(`已将「${targetDef.labelZh}」更新为 ${formatComboLabel(captured)}`, `Updated "${targetDef.labelEn}" to ${formatComboLabel(captured)}`), "success");
      } else if (res.reason === "reserved-combo") {
        setConflictPrompt(null);
        setRecorderMessage(
          L(`系统/浏览器保留组合键 ${formatComboLabel(captured)} 不可绑定，请换用其他组合键。`, `System/browser reserved combo ${formatComboLabel(captured)} cannot be bound. Try another combo.`),
        );
      }
    };

    window.addEventListener("keydown", onCaptureKey, { capture: true });
    return () => window.removeEventListener("keydown", onCaptureKey, { capture: true });
  }, [recordingActionId, registry, onNotify, L]);

  const panelSizesAtDefault =
    panelSizes.leftDrawerWidth === DEFAULT_PANEL_SIZES.leftDrawerWidth &&
    panelSizes.rightDrawerWidth === DEFAULT_PANEL_SIZES.rightDrawerWidth &&
    panelSizes.bottomConsoleHeight === DEFAULT_PANEL_SIZES.bottomConsoleHeight;

  const scopeLabel = useCallback(
    (scope: ShortcutScope): string => (scope === "global" ? L("全局工作台", "Global") : scope === "canvas" ? L("画布导航", "Canvas") : L("节点编辑", "Node Edit")),
    [L],
  );

  const filteredShortcuts = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return registry.catalog.filter((item) => {
      if (scopeFilter !== "all" && item.scope !== scopeFilter) return false;
      if (!q) return true;
      const binding = registry.getBinding(item.id);
      return [item.id, item.labelZh, item.labelEn, item.descriptionZh, item.descriptionEn, binding, formatComboLabel(binding), item.defaultCombo]
        .join(" ")
        .toLowerCase()
        .includes(q);
    });
  }, [registry, scopeFilter, searchQuery]);

  const handleResetAllShortcuts = useCallback((): void => {
    confirmDialog.ask({
      title: L("恢复全部默认快捷键？", "Reset All Shortcuts to Defaults?"),
      message: L(
        `将清除已自定义的 ${registry.customCount} 项快捷键覆盖，全部全局、画布与节点快捷键恢复出厂默认配置。`,
        `This clears all ${registry.customCount} custom shortcut override(s) and restores default bindings across Global, Canvas, and Node Edit.`,
      ),
      confirmLabel: L("恢复默认", "Reset All"),
      tone: "warn",
      onConfirm: () => {
        registry.resetAll();
        setRecordingActionId(null);
        setConflictPrompt(null);
        setRecorderMessage(null);
        onNotify(L("已恢复全部默认快捷键", "All keyboard shortcuts reset to defaults"), "success");
      },
    });
  }, [confirmDialog, registry, onNotify, L]);

  const handleConfirmOverwriteConflict = useCallback((): void => {
    if (!conflictPrompt) return;
    const res = registry.setBinding(conflictPrompt.actionId, conflictPrompt.combo, { resolveConflict: "overwrite" });
    if (res.ok) {
      const def = SHORTCUT_BY_ID[conflictPrompt.actionId];
      onNotify(
        L(`已覆盖冲突键位并将「${def.labelZh}」设为 ${formatComboLabel(conflictPrompt.combo)}`, `Overwrote conflict and bound "${def.labelEn}" to ${formatComboLabel(conflictPrompt.combo)}`),
        "success",
      );
      setRecordingActionId(null);
      setConflictPrompt(null);
      setRecorderMessage(null);
    }
  }, [conflictPrompt, registry, onNotify, L]);

  const handleExportJson = useCallback((): void => {
    try {
      const blob = new Blob([registry.exportJson()], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "calcite-shortcuts.json";
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      URL.revokeObjectURL(url);
      onNotify(L("已导出快捷键配置 calcite-shortcuts.json", "Exported calcite-shortcuts.json"), "success");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      onNotify(L(`导出失败：${msg}`, `Export failed: ${msg}`), "error");
    }
  }, [registry, onNotify, L]);

  const applyImportedJsonText = useCallback(
    (rawText: string): void => {
      try {
        const res = registry.importJson(rawText);
        setPasteImportOpen(false);
        setPasteJsonDraft("");
        setRecordingActionId(null);
        setConflictPrompt(null);
        onNotify(L(`已导入 ${res.importedCount} 项自定义快捷键配置`, `Imported ${res.importedCount} custom shortcut override(s)`), "success");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        onNotify(L(`导入失败：${msg}`, `Import failed: ${msg}`), "error");
      }
    },
    [registry, onNotify, L],
  );

  const handleImportFileChange = useCallback(
    (e: ChangeEvent<HTMLInputElement>): void => {
      const file = e.target.files?.[0];
      e.target.value = "";
      if (!file) return;
      void file.text().then(
        (text) => applyImportedJsonText(text),
        (err) => {
          const msg = err instanceof Error ? err.message : String(err);
          onNotify(L(`读取文件失败：${msg}`, `Failed to read file: ${msg}`), "error");
        },
      );
    },
    [applyImportedJsonText, onNotify, L],
  );

  const handleSearchKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape" && searchQuery) {
      e.preventDefault();
      setSearchQuery("");
    }
  };

  const handlePasteKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && pasteJsonDraft.trim()) {
      e.preventDefault();
      applyImportedJsonText(pasteJsonDraft);
    }
  };

  const navItems: ReadonlyArray<SettingsSubnavItem<HabitsShortcutsSubpage>> = useMemo(
    () => [
      {
        id: "habits",
        label: L("交互习惯与语言", "Habits & Language"),
        description: L("语言包、滚轮缩放/平移、背格吸附与面板尺寸", "Locale, wheel zoom/pan, grid snap & panel sizes"),
        icon: "sliders",
        badge: wheelMode === "zoom" ? L("缩放", "Zoom") : L("平移", "Pan"),
      },
      {
        id: "shortcuts",
        label: L("快捷键管理", "Keyboard Shortcuts"),
        description: L("全局、画布与节点快捷键自定义、冲突检测与导出", "Customize global, canvas & node shortcuts with conflict checks"),
        icon: "keyboard",
        badge: registry.customCount > 0 ? L(`${registry.customCount} 自定义`, `${registry.customCount} custom`) : registry.catalog.length,
      },
    ],
    [L, wheelMode, registry.customCount, registry.catalog.length],
  );

  const gestureRows: ReadonlyArray<readonly [string, string]> = [
    [L("鼠标滚轮", "Mouse Wheel"), wheelMode === "zoom" ? L("缩放画布", "Zoom canvas") : L("上下/双指平移画布", "Pan canvas")],
    [L("Ctrl / Cmd + 滚轮", "Ctrl / Cmd + Wheel"), L("精细缩放画布", "Zoom canvas")],
    [L("中键拖拽 / Space + 左键", "Middle Drag / Space + Drag"), L("临时抓手平移画布", "Pan canvas with hand tool")],
    [L("空白处左键拖拽", "Left-Drag on Blank"), L("拉框多选节点", "Box-select multiple nodes")],
    [L("双击空白画布", "Double-Click Blank"), L("呼出命令面板 / 原地新建节点", "Open command palette / quick create")],
    [L("双击节点卡片", "Double-Click Node"), L("打开右侧节点属性检查器", "Open right-hand node inspector")],
    [L("右键画布 / 节点 / 连线", "Right-Click Canvas / Node / Edge"), L("打开对应上下文快捷菜单", "Open contextual action menu")],
  ];

  const habitsMain = (
    <HabitsLanguageSection locale={locale} onSetLocale={setLocale} wheelMode={wheelMode} onSetWheelMode={setWheelMode} onNotify={onNotify} />
  );

  const habitsSubTop = (
    <section className="paper-panel habits-card" data-testid="habits-panel-sizes-card">
      <div className="habits-card-head">
        <div>
          <span className="eyebrow" style={{ margin: 0 }}>{L("工作区面板尺寸与重置", "Workspace Panel Sizes")}</span>
          <p className="hint" style={{ margin: "4px 0 0" }}>
            {L("展示当前持久化的侧栏与底栏像素宽度，随时一键还原默认布局。", "Current persisted drawer & console sizes with one-click reset to defaults.")}
          </p>
        </div>
        <span className={`tag mono ${panelSizesAtDefault ? "" : "green"}`}>
          {panelSizesAtDefault ? L("默认尺寸", "Default") : L("已调整", "Custom")}
        </span>
      </div>
      <div className="habits-kv-list">
        <div className="habits-kv-row">
          <span className="habits-kv-label">{L("左侧工作区栏宽度", "Left Workspace Sidebar")}</span>
          <span className="habits-kv-val mono" data-testid="habits-size-left">{panelSizes.leftDrawerWidth}px</span>
        </div>
        <div className="habits-kv-row">
          <span className="habits-kv-label">{L("右侧属性 / 助手抽屉宽度", "Right Inspector / Assistant Drawer")}</span>
          <span className="habits-kv-val mono" data-testid="habits-size-right">{panelSizes.rightDrawerWidth}px</span>
        </div>
        <div className="habits-kv-row">
          <span className="habits-kv-label">{L("底部控制台高度", "Bottom Console Height")}</span>
          <span className="habits-kv-val mono" data-testid="habits-size-bottom">{panelSizes.bottomConsoleHeight}px</span>
        </div>
      </div>
      <button
        type="button"
        className="btn small"
        data-testid="habits-reset-panels-btn"
        disabled={panelSizesAtDefault}
        onClick={() => {
          setPanelSizes(writePanelSizes(DEFAULT_PANEL_SIZES));
          onNotify(L("已恢复默认工作区面板尺寸", "Restored default workspace panel sizes"), "success");
        }}
        style={{ alignSelf: "flex-start", display: "inline-flex", alignItems: "center", gap: 6 }}
      >
        <UiIcon name="rotate-ccw" size={12} />
        <span>{L("恢复默认面板尺寸", "Reset Default Panel Sizes")}</span>
      </button>
    </section>
  );

  const habitsSubBottom = (
    <section className="paper-panel habits-card" data-testid="habits-gesture-cheatsheet">
      <div>
        <span className="eyebrow" style={{ margin: 0 }}>{L("当前键鼠手势速查", "Active Mouse & Gesture Cheat-Sheet")}</span>
        <p className="hint" style={{ margin: "4px 0 0" }}>
          {wheelMode === "zoom"
            ? L("已按当前「桌面鼠标缩放模式」动态更新。", "Reflects your active Desktop Mouse (Scroll to Zoom) mode.")
            : L("已按当前「触控板平移模式」动态更新。", "Reflects your active Trackpad (Scroll to Pan) mode.")}
        </p>
      </div>
      <div className="habits-gesture-list">
        {gestureRows.map(([gesture, meaning]) => (
          <div key={gesture} className="habits-gesture-row">
            <span className="mono" style={{ fontWeight: 600, color: "var(--text-1)" }}>{gesture}</span>
            <span style={{ color: "var(--text-2)", textAlign: "right" }}>{meaning}</span>
          </div>
        ))}
      </div>
    </section>
  );

  const scopePills: ReadonlyArray<{ id: ScopeFilter; label: string; count: number }> = [
    { id: "all", label: L("全部", "All"), count: registry.catalog.length },
    { id: "global", label: L("全局工作台", "Global"), count: registry.catalog.filter((i) => i.scope === "global").length },
    { id: "canvas", label: L("画布导航", "Canvas"), count: registry.catalog.filter((i) => i.scope === "canvas").length },
    { id: "node", label: L("节点编辑", "Node Edit"), count: registry.catalog.filter((i) => i.scope === "node").length },
  ];

  const shortcutsMain = (
    <section className="paper-panel habits-card" data-testid="shortcuts-manager-main">
      <div className="habits-card-head">
        <div>
          <span className="eyebrow" style={{ margin: 0 }}>{L("快捷键映射总表", "Keyboard Shortcuts Catalog")}</span>
          <p className="hint" style={{ margin: "4px 0 0" }}>
            {L(
              "全部快捷键由统一注册表驱动，修改后实时同步到全局热键、画布交互与画布 ? 速查卡。",
              "Powered by one unified shortcut registry — edits sync immediately to global hotkeys, canvas actions, and the ? overlay.",
            )}
          </p>
        </div>
        <button
          type="button"
          className="btn small"
          data-testid="shortcuts-reset-all-btn"
          disabled={registry.customCount === 0}
          onClick={handleResetAllShortcuts}
          style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
        >
          <UiIcon name="rotate-ccw" size={12} />
          <span>{L("恢复全部默认", "Reset All Defaults")}</span>
        </button>
      </div>

      <div className="shortcuts-toolbar">
        <div className="shortcuts-search-row">
          <div className="shortcuts-search-wrap">
            <span className="shortcuts-search-icon" aria-hidden="true"><UiIcon name="search" size={13} /></span>
            <input
              type="search"
              className="input"
              data-testid="shortcuts-search-input"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={handleSearchKeyDown}
              placeholder={L("搜索功能名称、说明或按键（如 Ctrl+K、撤销）…", "Search actions, descriptions, or keys (e.g. Ctrl+K, undo)…")}
              aria-label={L("搜索快捷键", "Search shortcuts")}
            />
          </div>
        </div>
        <div className="shortcuts-scope-pills" role="group" aria-label={L("按作用域筛选", "Filter by scope")}>
          {scopePills.map((pill) => {
            const active = scopeFilter === pill.id;
            return (
              <button
                key={pill.id}
                type="button"
                data-testid={`shortcuts-scope-${pill.id}`}
                aria-pressed={active}
                className={`shortcuts-scope-pill ${active ? "active" : ""}`}
                onClick={() => setScopeFilter(pill.id)}
              >
                <span>{pill.label}</span>
                <span className="mono" style={{ fontSize: 10, opacity: 0.78 }}>{pill.count}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="shortcuts-table-wrap">
        <table className="shortcuts-table" data-testid="shortcuts-table">
          <thead>
            <tr>
              <th scope="col">{L("功能动作", "Action")}</th>
              <th scope="col">{L("作用域", "Scope")}</th>
              <th scope="col">{L("当前快捷键", "Shortcut")}</th>
              <th scope="col">{L("操作", "Controls")}</th>
            </tr>
          </thead>
          <tbody>
            {filteredShortcuts.length === 0 ? (
              <tr>
                <td colSpan={4} style={{ textAlign: "center", padding: "20px 12px", color: "var(--text-3)" }}>
                  {L("没有匹配的快捷键条目", "No matching shortcuts found")}
                </td>
              </tr>
            ) : (
              filteredShortcuts.map((item) => {
                const binding = registry.getBinding(item.id);
                const customized = registry.isCustomized(item.id);
                const recording = recordingActionId === item.id;
                return (
                  <tr key={item.id} data-testid={`shortcut-row-${item.id}`} className={recording ? "is-recording" : undefined}>
                    <td>
                      <div className="shortcuts-action-cell">
                        <span className="shortcuts-action-title">{L(item.labelZh, item.labelEn)}</span>
                        <span className="shortcuts-action-desc">{L(item.descriptionZh, item.descriptionEn)}</span>
                      </div>
                    </td>
                    <td>
                      <span className="tag" style={{ fontSize: 10.5, whiteSpace: "nowrap" }}>{scopeLabel(item.scope)}</span>
                    </td>
                    <td>
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        {binding ? <KeycapSequence combo={binding} /> : <span className="tag" style={{ fontSize: 10.5 }}>{L("未绑定", "Unbound")}</span>}
                        {!customized && item.altDefaultCombos && item.altDefaultCombos.length > 0 && (
                          <span className="hint mono" style={{ margin: 0, fontSize: 10.5 }}>
                            / {item.altDefaultCombos.map((c) => formatComboLabel(c)).join(" / ")}
                          </span>
                        )}
                        {customized && <span className="tag green" style={{ fontSize: 10 }}>{L("已自定义", "Custom")}</span>}
                      </div>
                    </td>
                    <td>
                      <div className="shortcuts-row-actions">
                        {item.editable ? (
                          <>
                            <button
                              type="button"
                              className={`btn tiny ${recording ? "primary" : ""}`}
                              data-testid={`shortcut-rebind-${item.id}`}
                              onClick={() => {
                                setRecordingActionId(recording ? null : item.id);
                                setConflictPrompt(null);
                                setRecorderMessage(null);
                              }}
                            >
                              {recording ? L("取消录制", "Cancel") : L("重绑", "Rebind")}
                            </button>
                            {customized && (
                              <button
                                type="button"
                                className="btn tiny ghost"
                                data-testid={`shortcut-reset-${item.id}`}
                                onClick={() => {
                                  registry.resetBinding(item.id);
                                  if (recording) {
                                    setRecordingActionId(null);
                                    setConflictPrompt(null);
                                  }
                                  onNotify(L(`已重置「${item.labelZh}」快捷键`, `Reset shortcut for "${item.labelEn}"`), "info");
                                }}
                              >
                                {L("重置", "Reset")}
                              </button>
                            )}
                          </>
                        ) : (
                          <span className="hint" style={{ margin: 0, fontSize: 11 }}>{L("固定", "Fixed")}</span>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </section>
  );

  const activeRecordingDef = recordingActionId ? SHORTCUT_BY_ID[recordingActionId] : null;

  const shortcutsSubTop = (
    <section className="paper-panel habits-card" data-testid="shortcuts-recorder-panel">
      <div className="habits-card-head">
        <span className="eyebrow" style={{ margin: 0 }}>{L("按键录制与冲突检测", "Keybind Recorder & Conflict Check")}</span>
        <span className={`tag ${recordingActionId ? "green" : ""}`}>{recordingActionId ? L("正在录制", "Recording") : L("就绪", "Idle")}</span>
      </div>
      <div className={`shortcuts-recorder-box ${recordingActionId ? "active" : ""}`}>
        {activeRecordingDef ? (
          <>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <strong style={{ fontSize: 12.5 }}>{L(activeRecordingDef.labelZh, activeRecordingDef.labelEn)}</strong>
              <span className="tag" style={{ fontSize: 10.5 }}>{scopeLabel(activeRecordingDef.scope)}</span>
            </div>
            <p className="hint" style={{ margin: 0 }}>
              {L("请直接按下新的组合键… 按 Esc 取消录制，按 Backspace 恢复出厂默认。", "Press a new key combination now… Press Esc to cancel, or Backspace to restore default.")}
            </p>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span className="hint" style={{ margin: 0, fontSize: 11 }}>{L("当前按键：", "Current:")}</span>
              {registry.getBinding(activeRecordingDef.id) ? <KeycapSequence combo={registry.getBinding(activeRecordingDef.id)} /> : <span className="tag">{L("未绑定", "Unbound")}</span>}
            </div>
            {recorderMessage && <div className="banner warn" role="alert" style={{ margin: 0, fontSize: 11.5 }}>{recorderMessage}</div>}
            {conflictPrompt && (
              <div className="shortcuts-conflict-box" data-testid="shortcuts-conflict-box" role="alert">
                <div>
                  <strong>{L("检测到同作用域按键冲突：", "Same-scope shortcut conflict:")}</strong>{" "}
                  <span className="mono">{formatComboLabel(conflictPrompt.combo)}</span>{" "}
                  {L("已被", "is currently bound to")}{" "}
                  <strong>{conflictPrompt.conflicts.map((c) => L(c.labelZh, c.labelEn)).join(" / ")}</strong>
                  {L(" 占用。", ".")}
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <button type="button" className="btn tiny primary" data-testid="shortcuts-conflict-overwrite" onClick={handleConfirmOverwriteConflict}>
                    {L("覆盖冲突键位", "Overwrite Conflict")}
                  </button>
                  <button type="button" className="btn tiny ghost" data-testid="shortcuts-conflict-cancel" onClick={() => setConflictPrompt(null)}>
                    {L("取消", "Cancel")}
                  </button>
                </div>
              </div>
            )}
          </>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 7, fontSize: 12.5, fontWeight: 600 }}>
              <UiIcon name="keyboard" size={14} />
              <span>{L("点击左侧任意「重绑」开始录制", 'Click "Rebind" on any editable row to record')}</span>
            </div>
            <p className="hint" style={{ margin: 0 }}>
              {L("录制器会自动校验同作用域键位冲突，并拦截系统保留组合键（如 Ctrl+W / Alt+F4），避免误覆盖核心操作。", "Automatically checks same-scope conflicts and guards system-reserved combos (such as Ctrl+W / Alt+F4).")}
            </p>
          </div>
        )}
      </div>
    </section>
  );

  const shortcutsSubBottom = (
    <section className="paper-panel habits-card" data-testid="shortcuts-io-panel">
      <span className="eyebrow" style={{ margin: 0 }}>{L("配置导入 / 导出与防误触说明", "Export / Import & Input Safety")}</span>
      <div className="shortcuts-io-actions">
        <button type="button" className="btn small" data-testid="shortcuts-export-btn" onClick={handleExportJson} style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <UiIcon name="download" size={12} />
          <span>{L("导出 JSON", "Export JSON")}</span>
        </button>
        <button type="button" className="btn small" data-testid="shortcuts-import-btn" onClick={() => fileInputRef.current?.click()} style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <UiIcon name="upload" size={12} />
          <span>{L("导入 JSON 文件", "Import JSON File")}</span>
        </button>
        <button type="button" className="btn small ghost" data-testid="shortcuts-paste-toggle-btn" onClick={() => setPasteImportOpen((prev) => !prev)}>
          {pasteImportOpen ? L("收起粘贴框", "Hide Paste") : L("粘贴 JSON", "Paste JSON")}
        </button>
        <input ref={fileInputRef} type="file" accept=".json,application/json" style={{ display: "none" }} onChange={handleImportFileChange} />
      </div>

      {pasteImportOpen && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <textarea
            className="shortcuts-import-textarea"
            data-testid="shortcuts-import-textarea"
            value={pasteJsonDraft}
            onChange={(e) => setPasteJsonDraft(e.target.value)}
            onKeyDown={handlePasteKeyDown}
            placeholder='{"calciteShortcuts":1,"overrides":{"global.toggleAssistant":"Alt+A"}}'
            aria-label={L("粘贴快捷键配置 JSON", "Paste shortcuts JSON")}
          />
          <button
            type="button"
            className="btn tiny primary"
            data-testid="shortcuts-import-apply-btn"
            disabled={!pasteJsonDraft.trim()}
            onClick={() => applyImportedJsonText(pasteJsonDraft)}
            style={{ alignSelf: "flex-start" }}
          >
            {L("应用导入配置", "Apply Imported JSON")}
          </button>
        </div>
      )}

      <div className="habits-info-box">
        {L(
          "防误触与输入法保护：当焦点位于输入框、文本域、CodeMirror 编辑器、Excalidraw 白板或中文输入法组合态（IME Composing）时，快捷键会自动让路，绝不打断打字。在画布按 ? 可随时呼出同步了最新自定义键位的实时速查卡片。",
          "Input & IME safety: shortcuts automatically yield while typing inside inputs, textareas, CodeMirror, Excalidraw, or active IME composition. Press ? on the canvas anytime to inspect your live custom bindings.",
        )}
      </div>
    </section>
  );

  const sidebarFooter = (
    <div className="habits-sidebar-summary" data-testid="habits-sidebar-summary">
      <span>
        {registry.customCount > 0
          ? L(`已自定义 ${registry.customCount} 项快捷键`, `${registry.customCount} custom shortcut${registry.customCount === 1 ? "" : "s"}`)
          : L("全部快捷键为出厂默认", "All shortcuts at defaults")}
      </span>
      <span className="hint" style={{ margin: 0 }}>
        {wheelMode === "zoom" ? L("当前滚轮：缩放模式", "Wheel: Zoom mode") : L("当前滚轮：平移模式", "Wheel: Pan mode")}
      </span>
    </div>
  );

  return (
    <div data-testid="habits-shortcuts-workspace">
      <SettingsSubnavLayout
        testId="habits-shortcuts-subnav"
        navTitle={L("习惯与快捷键", "Habits & Shortcuts")}
        navAriaLabel={L("习惯与快捷键子导航", "Habits and shortcuts sub-navigation")}
        items={navItems}
        activeId={subpage}
        onSelect={setSubpage}
        main={subpage === "habits" ? habitsMain : shortcutsMain}
        subTop={subpage === "habits" ? habitsSubTop : shortcutsSubTop}
        subBottom={subpage === "habits" ? habitsSubBottom : shortcutsSubBottom}
        sidebarFooter={sidebarFooter}
      />
      {confirmDialog.dialog}
    </div>
  );
}
