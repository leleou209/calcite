import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ExecMode, NodeClassId, NodeConfig, NodePortsConfig, PortDef, PortOverflowMode, Prefab, PrefabAssetKind, PrefabPresentationDefaults } from "../../types.ts";
import type { FlowRunState } from "../../lib/flow-graph.ts";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import type { CalciteMenuItem } from "../../components/CalciteUi.tsx";
import { useConfirmDialog } from "../../components/ConfirmAction.tsx";
import { ElementIcon, type ElementIconCategoryId } from "../../components/icons.tsx";
import { getNodeClassSpec, resolveNodeClass } from "../../lib/node-kind-registry.ts";
import { buildCategoryChips, resolvePrefabCategory, type PrefabCategoryFilter } from "../../lib/prefab-category-view.ts";
import { resolveEffectivePrefabPresentation } from "../../lib/node-presentation.ts";
import {
  autoArrangeChamberNodes, clonePrefabAsStandalone, createBlankChamberPrefabDraft, createBlankNodePrefabDraft,
  createBlankPackPrefabDraft, createVariantDraftFromPrefab, detectActiveCapabilities, findPrefabInstancesInTopology,
  getCleanPrefabDisplayName, getNodeAppearanceSpec, getPrefabExposedControls, resolveAssetKind,
  setPrefabExposedControls, syncChamberPrefabPorts, validatePrefabDraftForSave, type ExposedControlDef,
} from "../../lib/prefab-factory-logic.ts";
import { type PrefabFactoryProps, LibraryFilter, InspectorTabId, getLocalizedPrefabName, getEffectivePorts } from "./factory-helpers.ts";
import { PfContextMenuState, clampStageZoom, isEditableTarget, useCanvasWheelMode } from "./MiniFlowDropCanvas.tsx";
import type { StageGeometryTool } from "./StageGeometryEditorOverlay.tsx";
import {
  applyLabValuesToPrefabDraft, applyPresentationPatch, buildPresentationDefaults,
  createPortForSide, filterLibraryPrefabs, isBuiltinPrefab, movePortAcrossSides, normalizePrefabForSave,
  patchPortInList, reorderPortsToIndex, usePrefabDraftHistory,
} from "./usePrefabDraftHistory.ts";

export interface StageCameraBridge {
  readonly animateTo: (target: { zoom?: number; pan?: { x: number; y: number } }, durationMs?: number) => void;
  readonly jumpTo: (state: { zoom?: number; pan?: { x: number; y: number } }) => void;
}

export function usePrefabFactoryCore(props: PrefabFactoryProps) {
  const [locale] = useLocale();
  const { server, transport, interactionStore, onRefresh, initialPrefabId, onClearInitialPrefabId, onPlaceOnCanvas } = props;
  const confirmDialog = useConfirmDialog();

  const allPrefabs = useMemo(
    () =>
      Object.values(server.prefabs)
        .filter((p) => p.archived !== true)
        .sort((a, b) => {
          const d = (a.builtin ? 1 : 0) - (b.builtin ? 1 : 0);
          return d !== 0 ? d : a.name.localeCompare(b.name, "zh-Hans-CN") || a.id.localeCompare(b.id);
        }),
    [server.prefabs],
  );
  const allPrefabIds = useMemo(() => Object.keys(server.prefabs), [server.prefabs]);

  const [filter, setFilter] = useState<LibraryFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [categoryFilter, setCategoryFilter] = useState<PrefabCategoryFilter>("all");
  const [collapsedCategoryGroups, setCollapsedCategoryGroups] = useState<ReadonlySet<string>>(() => new Set());
  const [myPrefabsCollapsed, setMyPrefabsCollapsed] = useState(false);
  const [builtinsCollapsed, setBuiltinsCollapsed] = useState(false);
  const [inspectorTab, setInspectorTabRaw] = useState<InspectorTabId>("basics");
  const setInspectorTab = useCallback((next: InspectorTabId) => {
    if (next === "ports" || next === "controls") setInspectorTabRaw("interface");
    else if (next === "guide") setInspectorTabRaw("pack-members");
    else setInspectorTabRaw(next);
  }, []);
  const [iconPickerCategory, setIconPickerCategory] = useState<ElementIconCategoryId | "all">("all");
  const [draft, setDraft] = useState<Prefab>(() => {
    if (initialPrefabId && server.prefabs[initialPrefabId]) return structuredClone(server.prefabs[initialPrefabId]!);
    const first = allPrefabs[0];
    return first ? structuredClone(first) : createBlankNodePrefabDraft("agent", { existingIds: allPrefabIds });
  });
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [syncingInstances, setSyncingInstances] = useState(false);
  const [manualIdEdited, setManualIdEdited] = useState(false);
  const [selectedPort, setSelectedPort] = useState<{ side: "in" | "out"; id: string } | null>(null);
  const [selectedSubNodeId, setSelectedSubNodeId] = useState<string | null>(null);
  const [selectedSubEdgeId, setSelectedSubEdgeId] = useState<string | null>(null);
  const [previewControlValues, setPreviewControlValues] = useState<Record<string, string | number | boolean>>({});
  const [showChamberCardPreview, setShowChamberCardPreview] = useState(false);
  const [packFitViewNonce, setPackFitViewNonce] = useState(0);
  const [canvasContextMenu, setCanvasContextMenu] = useState<PfContextMenuState | null>(null);
  const wheelMode = useCanvasWheelMode();

  // 单节点预览舞台的独立视口变换与精密编辑态
  const [stageZoom, setStageZoom] = useState(1);
  const [stagePan, setStagePan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [stageSpacePanning, setStageSpacePanning] = useState(false);
  const [stageDraggingPan, setStageDraggingPan] = useState(false);
  const [anchorDriftOffset, setAnchorDriftOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [hoveredStagePart, setHoveredStagePart] = useState<string | null>(null);
  const [selectedVertexIndex, setSelectedVertexIndex] = useState<number | null>(null);
  const nodeStageRef = useRef<HTMLDivElement | null>(null);
  const stagePanDragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);
  const stageCameraBridgeRef = useRef<StageCameraBridge | null>(null);

  // Node v2 · 工厂 6 态双通道实时实验室状态（纯预览，绝不污染预制件存档）
  const [labViewMode, setLabViewMode] = useState<"shaded" | "clay" | "split">("shaded");
  const [labRunState, setLabRunState] = useState<FlowRunState>("ready");
  const [labSelected, setLabSelected] = useState(false);
  const [labExecMode, setLabExecMode] = useState<ExecMode>("active");
  const [labCollapsed, setLabCollapsed] = useState(false);
  const [labShowSimWires, setLabShowSimWires] = useState(false);
  const [labExtraInPorts, setLabExtraInPorts] = useState(0);
  const [labExtraOutPorts, setLabExtraOutPorts] = useState(0);
  const [labSocketizedParams, setLabSocketizedParams] = useState<string[]>([]);
  const [labRailScroll, setLabRailScroll] = useState<{ in: number; out: number }>({ in: 0, out: 0 });
  const [labExpandedGroups, setLabExpandedGroups] = useState<ReadonlySet<string>>(() => new Set());
  const [labOverflowOverride, setLabOverflowOverride] = useState<PortOverflowMode | undefined>(undefined);
  const [stageTool, setStageTool] = useState<StageGeometryTool>("interact");
  const [stageSnapStep, setStageSnapStep] = useState<0.5 | 1>(0.5);

  const draftRef = useRef<Prefab>(draft);
  draftRef.current = draft;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const stageZoomRef = useRef(stageZoom);
  stageZoomRef.current = stageZoom;
  const stagePanRef = useRef(stagePan);
  stagePanRef.current = stagePan;
  const anchorDriftRef = useRef(anchorDriftOffset);
  anchorDriftRef.current = anchorDriftOffset;
  const unlockTransitionRef = useRef(false);
  const pendingForkOriginRef = useRef<{ variantId: string; origin: Prefab } | null>(null);
  const history = usePrefabDraftHistory(() => draftRef.current);

  const resetStageViewport = useCallback(() => {
    if (stageCameraBridgeRef.current) stageCameraBridgeRef.current.animateTo({ zoom: 1, pan: { x: 0, y: 0 } });
    else { setStageZoom(1); setStagePan({ x: 0, y: 0 }); }
  }, []);

  const animateOrSetStageZoom = useCallback((nextZoom: number) => {
    const clamped = clampStageZoom(Math.round(nextZoom * 100) / 100);
    if (stageCameraBridgeRef.current) stageCameraBridgeRef.current.animateTo({ zoom: clamped });
    else setStageZoom(clamped);
  }, []);

  // 切换预制件时重置舞台视口、右键菜单与实验室模拟计数（自动派生或撤销切回时保留当前工具与视口）
  useEffect(() => {
    if (unlockTransitionRef.current) { unlockTransitionRef.current = false; return; }
    if (stageCameraBridgeRef.current) stageCameraBridgeRef.current.jumpTo({ zoom: 1, pan: { x: 0, y: 0 } });
    else { setStageZoom(1); setStagePan({ x: 0, y: 0 }); }
    setAnchorDriftOffset({ x: 0, y: 0 });
    setHoveredStagePart(null);
    setSelectedVertexIndex(null);
    setCanvasContextMenu(null);
    setLabExtraInPorts(0);
    setLabExtraOutPorts(0);
    setLabSocketizedParams([]);
    setLabRailScroll({ in: 0, out: 0 });
    setLabExpandedGroups(new Set());
    setLabOverflowOverride(undefined);
    setStageTool("interact");
  }, [draft.id]);

  // 全局关闭自定义右键菜单（Escape / 点击外部 / 失焦）
  useEffect(() => {
    if (!canvasContextMenu) return;
    const close = () => setCanvasContextMenu(null);
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    const onPointerDown = (e: PointerEvent) => {
      if ((e.target as HTMLElement | null)?.closest?.('[data-testid="pf-canvas-context-menu"]')) return;
      close();
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
    };
  }, [canvasContextMenu]);

  // 响应从外部传入的 initialPrefabId
  useEffect(() => {
    if (!initialPrefabId) return;
    const target = server.prefabs[initialPrefabId];
    if (target) {
      const cloned = structuredClone(target);
      history.resetHistory();
      pendingForkOriginRef.current = null;
      draftRef.current = cloned;
      setDraft(cloned);
      setDirty(false);
      setManualIdEdited(false);
      setSelectedSubNodeId(null);
      setSelectedSubEdgeId(null);
      setSelectedPort(null);
      setSelectedVertexIndex(null);
      setHoveredStagePart(null);
      setPreviewControlValues({});
    }
    onClearInitialPrefabId?.();
  }, [initialPrefabId, server.prefabs, onClearInitialPrefabId, history]);

  const isBuiltin = isBuiltinPrefab(draft);
  const isSavedOnServer = Boolean(server.prefabs[draft.id]);
  const assetKind: PrefabAssetKind = resolveAssetKind(draft);
  const nodeClass: NodeClassId = assetKind === "chamber" ? "chamber" : resolveNodeClass(draft.primitive, draft.defaults);
  const appearanceSpec = useMemo(() => getNodeAppearanceSpec(nodeClass), [nodeClass]);
  const nodeClassSpec = useMemo(() => getNodeClassSpec(nodeClass), [nodeClass]);
  const exposedControls = useMemo(() => getPrefabExposedControls(draft), [draft]);
  const effectivePresentation = useMemo(() => resolveEffectivePrefabPresentation(draft, server.prefabs), [draft, server.prefabs]);
  const presentation = useMemo(() => buildPresentationDefaults(effectivePresentation), [effectivePresentation]);
  const effectivePorts = useMemo(() => getEffectivePorts(draft, server.prefabs), [draft, server.prefabs]);
  const activeCapabilities = useMemo(() => detectActiveCapabilities(draft.primitive, draft.defaults), [draft.primitive, draft.defaults]);
  const visibleTabs = useMemo<Array<{ id: InspectorTabId; label: string; badge?: number }>>(() => {
    if (assetKind === "pack") {
      return [
        { id: "basics", label: pickLocale(locale, "配置", "Config") },
        { id: "pack-members", label: pickLocale(locale, "成员", "Members"), badge: (draft.pack?.nodes.length ?? 0) || undefined },
      ];
    }
    const interfaceCount = effectivePorts.inputs.length + effectivePorts.outputs.length + exposedControls.length;
    return [
      { id: "basics", label: pickLocale(locale, "配置", "Config") },
      { id: "interface", label: pickLocale(locale, "接口", "Interface"), badge: interfaceCount || undefined },
      { id: "appearance", label: pickLocale(locale, "外观", "Look") },
    ];
  }, [assetKind, draft.pack?.nodes.length, effectivePorts.inputs.length, effectivePorts.outputs.length, exposedControls.length, locale]);

  useEffect(() => {
    if (!visibleTabs.some((t) => t.id === inspectorTab)) setInspectorTab("basics");
  }, [visibleTabs, inspectorTab]);

  const instanceCountByPrefabId = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const node of Object.values(server.topology?.nodes ?? {})) {
      if (node.lifecycle === "active" && node.prefabId) counts[node.prefabId] = (counts[node.prefabId] ?? 0) + 1;
    }
    return counts;
  }, [server.topology]);

  const activeInstances = useMemo(() => findPrefabInstancesInTopology(draft, server.topology), [draft, server.topology]);
  const outdatedInstances = useMemo(() => activeInstances.filter((i) => i.isOutdated), [activeInstances]);

  const { myPrefabs, builtinPrefabs, categoryCounts } = useMemo(
    () => filterLibraryPrefabs(allPrefabs, filter, searchQuery, categoryFilter, locale),
    [allPrefabs, filter, searchQuery, categoryFilter, locale],
  );
  const categoryChips = useMemo(() => buildCategoryChips(categoryCounts, locale), [categoryCounts, locale]);
  const draftCategory = useMemo(() => resolvePrefabCategory(draft, locale), [draft, locale]);

  // ── 自动派生、历史事务与草稿更新辅助 ─────────────────────────────────
  /** 若当前正在检视系统只读内置模板，在用户开始编辑任意属性或拖拽时无缝自动派生可编辑副本。 */
  const ensureEditableDraft = useCallback((): Prefab => {
    const current = draftRef.current;
    if (!isBuiltinPrefab(current)) return current;
    const variant = createVariantDraftFromPrefab(current, allPrefabIds, {
      customSuffix: pickLocale(locale, "自定义版", "Custom"),
    });
    unlockTransitionRef.current = true;
    pendingForkOriginRef.current = { variantId: variant.id, origin: structuredClone(current) };
    draftRef.current = variant;
    setDraft(variant);
    setDirty(true);
    setManualIdEdited(false);
    interactionStore.notify(
      pickLocale(
        locale,
        `已自动派生「${getCleanPrefabDisplayName(current.name)}」自定义副本，现在可自由编辑`,
        `Auto-derived custom variant from "${getLocalizedPrefabName(current, locale)}" for direct editing`,
      ),
      "info",
    );
    return variant;
  }, [allPrefabIds, interactionStore, locale]);

  const mutateDraft = useCallback(
    (updater: (prev: Prefab) => Prefab, opts?: { skipHistory?: boolean; autoFork?: boolean }) => {
      const rawPrev = draftRef.current;
      const base = opts?.autoFork !== false && isBuiltinPrefab(rawPrev) ? ensureEditableDraft() : rawPrev;
      const next = updater(base);
      if (next === base) return;
      if (!opts?.skipHistory && !history.isTransactionActive()) {
        const pending = pendingForkOriginRef.current;
        if (pending && pending.variantId === base.id) {
          history.pushSnapshot(pending.origin);
          pendingForkOriginRef.current = null;
        } else {
          history.pushSnapshot(rawPrev);
        }
      }
      draftRef.current = next;
      setDraft(next);
      setDirty(true);
    },
    [ensureEditableDraft, history],
  );

  const mutateEditableDraft = useCallback(
    (updater: (prev: Prefab) => Prefab, opts?: { skipHistory?: boolean }) => mutateDraft(updater, { ...opts, autoFork: true }),
    [mutateDraft],
  );

  const restoreHistoryDraft = useCallback((restored: Prefab) => {
    if (restored.id !== draftRef.current.id) unlockTransitionRef.current = true;
    pendingForkOriginRef.current = null;
    draftRef.current = restored;
    setDraft(restored);
    if (isBuiltinPrefab(restored)) { setDirty(false); setManualIdEdited(false); }
    else {
      const saved = server.prefabs[restored.id];
      setDirty(!(saved && JSON.stringify(saved) === JSON.stringify(restored)));
    }
  }, [server.prefabs]);

  const handleUndo = useCallback(() => {
    const restored = history.undo(draftRef.current);
    if (restored) restoreHistoryDraft(restored);
  }, [history, restoreHistoryDraft]);

  const handleRedo = useCallback(() => {
    const restored = history.redo(draftRef.current);
    if (restored) restoreHistoryDraft(restored);
  }, [history, restoreHistoryDraft]);

  const beginDragTx = useCallback(
    (labelOrOpts?: string | { autoFork?: boolean }): Prefab => {
      const autoFork = typeof labelOrOpts === "object" && labelOrOpts ? labelOrOpts.autoFork !== false : true;
      const current = draftRef.current;
      const pending = pendingForkOriginRef.current;
      let baseBefore = current;
      let wasDirty = dirtyRef.current;
      let forked = false;
      if (pending && pending.variantId === current.id) {
        baseBefore = pending.origin;
        wasDirty = false;
        forked = true;
        pendingForkOriginRef.current = null;
      } else if (autoFork && isBuiltinPrefab(current)) {
        baseBefore = current;
        wasDirty = dirtyRef.current;
        const variant = ensureEditableDraft();
        pendingForkOriginRef.current = null;
        forked = variant.id !== current.id;
      }
      history.beginTransaction(baseBefore, wasDirty, forked);
      return draftRef.current;
    },
    [ensureEditableDraft, history],
  );

  const updateDragTx = useCallback((updater: (prev: Prefab) => Prefab) => {
    mutateDraft(updater, { skipHistory: true, autoFork: false });
  }, [mutateDraft]);

  const commitDragTx = useCallback(() => {
    history.commitTransaction(draftRef.current);
    const drift = anchorDriftRef.current;
    if (drift.x !== 0 || drift.y !== 0) {
      const nextPan = { x: Math.round(stagePanRef.current.x + drift.x), y: Math.round(stagePanRef.current.y + drift.y) };
      if (stageCameraBridgeRef.current) stageCameraBridgeRef.current.jumpTo({ pan: nextPan });
      else setStagePan(nextPan);
      setAnchorDriftOffset({ x: 0, y: 0 });
    }
  }, [history]);

  const abortDragTx = useCallback((): boolean => {
    const res = history.abortTransaction();
    if (!res) return false;
    if (res.restoreDraft.id !== draftRef.current.id) unlockTransitionRef.current = true;
    pendingForkOriginRef.current = null;
    draftRef.current = res.restoreDraft;
    setDraft(res.restoreDraft);
    setDirty(res.restoreDirty);
    if (res.revertedFork) setManualIdEdited(false);
    setAnchorDriftOffset({ x: 0, y: 0 });
    return true;
  }, [history]);

  const updateDefaults = useCallback(
    (patch: Partial<NodeConfig> | ((prev: Partial<NodeConfig>) => Partial<NodeConfig>)) => {
      mutateEditableDraft((prev) => ({
        ...prev,
        defaults: typeof patch === "function" ? patch(structuredClone(prev.defaults ?? {})) : { ...prev.defaults, ...patch },
      }));
    },
    [mutateEditableDraft],
  );

  const updatePresentation = useCallback(
    (patch: Partial<PrefabPresentationDefaults>, baseOverride?: Prefab, opts?: { skipHistory?: boolean }) => {
      mutateDraft((prev) => applyPresentationPatch(baseOverride && prev.id !== baseOverride.id ? baseOverride : prev, patch), opts);
    },
    [mutateDraft],
  );

  const updateExposedControls = useCallback(
    (updater: (prev: ExposedControlDef[]) => ExposedControlDef[]) => {
      mutateEditableDraft((prev) => setPrefabExposedControls(prev, updater(getPrefabExposedControls(prev))));
    },
    [mutateEditableDraft],
  );

  // ── 脏草稿保护 + 切换 / 新建 / 自定义版 / 克隆 ───────────────────────
  const confirmDiscardIfDirty = useCallback((onProceed: () => void) => {
    if (!dirtyRef.current) { onProceed(); return; }
    confirmDialog.ask({
      title: pickLocale(locale, "放弃未保存修改？", "Discard Unsaved Changes?"),
      message: pickLocale(
        locale,
        `当前草稿「${getCleanPrefabDisplayName(draftRef.current.name)}」有尚未保存的修改，继续操作将丢失这些更改。`,
        `Current draft "${getLocalizedPrefabName(draftRef.current, locale)}" has unsaved changes. Continuing will discard them.`,
      ),
      confirmLabel: pickLocale(locale, "放弃并继续", "Discard & Continue"),
      tone: "warn",
      onConfirm: onProceed,
    });
  }, [confirmDialog, locale]);

  const applySwitchedDraft = useCallback((next: Prefab, nextDirty: boolean, resetTab = false) => {
    history.resetHistory();
    pendingForkOriginRef.current = null;
    draftRef.current = next;
    setDraft(next);
    setDirty(nextDirty);
    setManualIdEdited(false);
    if (resetTab) setInspectorTab("basics");
    setSelectedPort(null);
    setSelectedSubNodeId(null);
    setSelectedSubEdgeId(null);
    setSelectedVertexIndex(null);
    setHoveredStagePart(null);
    setPreviewControlValues({});
  }, [history]);

  const selectPrefabFromLibrary = useCallback((prefab: Prefab) => {
    if (prefab.id === draftRef.current.id) return;
    confirmDiscardIfDirty(() => applySwitchedDraft(structuredClone(prefab), false));
  }, [confirmDiscardIfDirty, applySwitchedDraft]);

  const handleCreateNewNode = useCallback(
    (cls: NodeClassId = "agent") => confirmDiscardIfDirty(() => applySwitchedDraft(createBlankNodePrefabDraft(cls, { existingIds: allPrefabIds }), true, true)),
    [allPrefabIds, confirmDiscardIfDirty, applySwitchedDraft],
  );
  const handleCreateNewChamber = useCallback(
    () => confirmDiscardIfDirty(() => applySwitchedDraft(createBlankChamberPrefabDraft({ existingIds: allPrefabIds }), true, true)),
    [allPrefabIds, confirmDiscardIfDirty, applySwitchedDraft],
  );
  const handleCreateNewPack = useCallback(
    () => confirmDiscardIfDirty(() => applySwitchedDraft(createBlankPackPrefabDraft({ existingIds: allPrefabIds, withSampleNodes: true }), true, true)),
    [allPrefabIds, confirmDiscardIfDirty, applySwitchedDraft],
  );

  const newMenuItems: CalciteMenuItem[] = useMemo(() => [
    {
      key: "pf-new-node-item", icon: <ElementIcon name="agent" size={14} />,
      label: pickLocale(locale, "单节点预制件", "Node Prefab"),
      hint: pickLocale(locale, "定制外观、点位与可调参数的复用节点", "Reusable node with custom look, ports, and controls"),
      onSelect: () => handleCreateNewNode("agent"),
    },
    {
      key: "pf-new-chamber-item", icon: <ElementIcon name="chamber" size={14} />,
      label: pickLocale(locale, "内联子流程", "Inline Subflow"),
      hint: pickLocale(locale, "内部多节点封装为可复用子流程，对外暴露引脚与调值", "Encapsulate multi-node subflows with exposed pins & controls"),
      onSelect: handleCreateNewChamber,
    },
    {
      key: "pf-new-pack-item", icon: <ElementIcon name="package" size={14} />,
      label: pickLocale(locale, "节点包（快捷组合）", "Node Pack"),
      hint: pickLocale(locale, "多节点连线模板，拖入画布自动展开", "Multi-node template that expands automatically on canvas"),
      onSelect: handleCreateNewPack,
    },
  ], [handleCreateNewNode, handleCreateNewChamber, handleCreateNewPack, locale]);

  const handleCreateVariant = useCallback(() => {
    confirmDiscardIfDirty(() => {
      const source = draftRef.current;
      applySwitchedDraft(createVariantDraftFromPrefab(source, allPrefabIds, { customSuffix: pickLocale(locale, "自定义版", "Custom") }), true, true);
      interactionStore.notify(
        pickLocale(locale, `已基于「${getCleanPrefabDisplayName(source.name)}」创建自定义版，编辑后点击「保存」入库`, `Created custom variant from "${getLocalizedPrefabName(source, locale)}". Click Save to store it.`),
        "info",
      );
    });
  }, [allPrefabIds, confirmDiscardIfDirty, applySwitchedDraft, interactionStore, locale]);

  const handleCloneStandalone = useCallback(() => {
    confirmDiscardIfDirty(() => {
      const source = draftRef.current;
      applySwitchedDraft(clonePrefabAsStandalone(source, allPrefabIds, server.prefabs), true, true);
      interactionStore.notify(
        pickLocale(locale, `已复制「${getCleanPrefabDisplayName(source.name)}」为独立预制件`, `Cloned "${getLocalizedPrefabName(source, locale)}" as a standalone prefab`),
        "info",
      );
    });
  }, [allPrefabIds, server.prefabs, confirmDiscardIfDirty, applySwitchedDraft, interactionStore, locale]);

  // ── 保存 / 放入画布 / 归档 / 一键同步画布实例 ───────────────────────
  const handleSavePrefab = useCallback(async (): Promise<Prefab | null> => {
    if (saving) return null;
    const normalized = normalizePrefabForSave(draftRef.current, isSavedOnServer, allPrefabIds);
    const err = validatePrefabDraftForSave(normalized);
    if (err) { interactionStore.notify(err, "warn"); return null; }
    setSaving(true);
    try {
      const saved = await transport.rpc<Prefab>("prefab.save", { prefab: normalized });
      const cloned = structuredClone(saved);
      pendingForkOriginRef.current = null;
      draftRef.current = cloned;
      setDraft(cloned);
      setDirty(false);
      setManualIdEdited(false);
      await onRefresh();
      interactionStore.notify(pickLocale(locale, `已保存「${saved.name}」（v${saved.version}）`, `Saved "${saved.name}" (v${saved.version})`), "success");
      return saved;
    } catch (e) {
      interactionStore.notify(pickLocale(locale, `保存失败：${(e as Error).message}`, `Save failed: ${(e as Error).message}`), "error");
      return null;
    } finally { setSaving(false); }
  }, [saving, isSavedOnServer, allPrefabIds, transport, onRefresh, interactionStore, locale]);

  const handlePlaceOnCanvas = useCallback(async () => {
    let target: Prefab = draftRef.current;
    if (!isBuiltinPrefab(target) && (dirtyRef.current || !isSavedOnServer)) {
      const saved = await handleSavePrefab();
      if (!saved) return;
      target = saved;
    }
    if (onPlaceOnCanvas) await onPlaceOnCanvas(target);
    else {
      interactionStore.notify(
        pickLocale(locale, `「${getCleanPrefabDisplayName(target.name)}」已就绪，请切换到画布页从节点库中拖入使用`, `"${getLocalizedPrefabName(target, locale)}" is ready; drag it from the palette on the Canvas page.`),
        "info",
      );
    }
  }, [isSavedOnServer, handleSavePrefab, onPlaceOnCanvas, interactionStore, locale]);

  const handleSyncCanvasInstances = useCallback(async (targetUids?: string[]): Promise<boolean> => {
    if (syncingInstances || !server.topology) return false;
    const uids = targetUids && targetUids.length > 0 ? targetUids : outdatedInstances.map((i) => i.uid);
    if (uids.length === 0) return false;
    const current = draftRef.current;
    setSyncingInstances(true);
    try {
      const res = await transport.rpc<{ ok?: boolean; message?: string }>("graph.apply", {
        graphId: server.topology.id,
        baseVersion: server.topology.version,
        idempotencyKey: `pf-sync-${current.id}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        message: pickLocale(locale, `同步 ${uids.length} 个「${getCleanPrefabDisplayName(current.name)}」实例至 v${current.version}`, `Sync ${uids.length} "${getLocalizedPrefabName(current, locale)}" instance(s) to v${current.version}`),
        commitMode: "snapshot",
        ops: uids.map((uid) => ({ op: "rebind_node_prefab", uid, prefabId: current.id, clearMatchingOverrides: true })),
      });
      if (res && res.ok === false) {
        interactionStore.notify(res.message || pickLocale(locale, "同步画布实例被拒绝", "Instance sync rejected"), "error");
        return false;
      }
      await onRefresh();
      interactionStore.notify(pickLocale(locale, `已同步 ${uids.length} 个画布实例至 v${current.version}`, `Synced ${uids.length} canvas instance(s) to v${current.version}`), "success");
      return true;
    } catch (e) {
      interactionStore.notify(pickLocale(locale, `同步画布实例失败：${(e as Error).message}`, `Instance sync failed: ${(e as Error).message}`), "error");
      return false;
    } finally { setSyncingInstances(false); }
  }, [syncingInstances, server.topology, outdatedInstances, transport, onRefresh, interactionStore, locale]);

  const handleArchivePrefab = useCallback(() => {
    if (isBuiltin) return;
    if (!isSavedOnServer) {
      confirmDialog.ask({
        title: pickLocale(locale, "放弃未保存草稿", "Discard Unsaved Draft"),
        message: pickLocale(locale, `确定放弃尚未入库的草稿「${draft.name}」吗？`, `Discard unsaved draft "${draft.name}"?`),
        confirmLabel: pickLocale(locale, "放弃草稿", "Discard"),
        tone: "warn",
        onConfirm: () => applySwitchedDraft(structuredClone(allPrefabs[0] ?? createBlankNodePrefabDraft("agent", { existingIds: allPrefabIds })), false),
      });
      return;
    }
    confirmDialog.ask({
      title: "移除自定义预制件",
      ...(locale === "en-US" ? { title: "Remove Custom Prefab" } : {}),
      message: pickLocale(
        locale,
        `确定移除「${draft.name}」吗？${activeInstances.length > 0 ? `（当前画布有 ${activeInstances.length} 处引用，移除时会自动转为独立节点保留，画布不会受损。）` : "移除后将从预制件库隐藏。"}`,
        `Remove "${draft.name}"? ${activeInstances.length > 0 ? `(${activeInstances.length} canvas instance(s) will be unpacked safely into standalone nodes.)` : "It will be archived from the prefab library."}`,
      ),
      detail: pickLocale(locale, `v${draft.version} · 当前画布引用 ${activeInstances.length} 处`, `v${draft.version} · ${activeInstances.length} canvas instance(s)`),
      confirmLabel: pickLocale(locale, "确认移除", "Remove"),
      tone: "danger",
      onConfirm: async () => {
        try {
          await transport.rpc<Prefab>("prefab.save", { prefab: { ...draft, archived: true } });
          await onRefresh();
          interactionStore.notify(pickLocale(locale, `已移除「${draft.name}」`, `Removed "${draft.name}"`), "success");
          const nextPick = allPrefabs.find((p) => p.id !== draft.id);
          applySwitchedDraft(nextPick ? structuredClone(nextPick) : createBlankNodePrefabDraft("agent", { existingIds: allPrefabIds }), false);
        } catch (e) {
          interactionStore.notify(pickLocale(locale, `移除失败：${(e as Error).message}`, `Remove failed: ${(e as Error).message}`), "error");
        }
      },
    });
  }, [isBuiltin, isSavedOnServer, confirmDialog, draft, activeInstances.length, transport, onRefresh, interactionStore, allPrefabs, allPrefabIds, applySwitchedDraft, locale]);

  // ── 端口编辑（内置模板自动派生；支持直移索引与跨侧移动） ──────────────
  const applyPortsUpdate = useCallback((nextPorts: NodePortsConfig, baseOverride?: Prefab) => {
    mutateEditableDraft((prev) => {
      const src = baseOverride && prev.id !== baseOverride.id ? baseOverride : prev;
      const updated: Prefab = { ...src, defaults: { ...src.defaults, ports: nextPorts } };
      return resolveAssetKind(updated) === "chamber" ? syncChamberPrefabPorts(updated, "outer_to_inner") : updated;
    });
  }, [mutateEditableDraft]);

  const handleAddPort = useCallback((side: "in" | "out") => {
    const editable = ensureEditableDraft();
    const curIn = [...effectivePorts.inputs];
    const curOut = [...effectivePorts.outputs];
    const list = side === "in" ? curIn : curOut;
    const created = createPortForSide(side, list, assetKind, locale);
    list.push(created);
    applyPortsUpdate({ inputs: curIn, outputs: curOut }, editable);
    setSelectedPort({ side, id: created.id });
  }, [ensureEditableDraft, effectivePorts, assetKind, applyPortsUpdate, locale]);

  const handleUpdatePort = useCallback((side: "in" | "out", index: number, patch: Partial<PortDef>) => {
    const next = patchPortInList(side, effectivePorts, index, patch);
    if (next) applyPortsUpdate(next, ensureEditableDraft());
  }, [ensureEditableDraft, effectivePorts, applyPortsUpdate]);

  const handleRemovePort = useCallback((side: "in" | "out", index: number) => {
    const removed = (side === "in" ? effectivePorts.inputs : effectivePorts.outputs)[index];
    const curIn = effectivePorts.inputs.filter((_, i) => !(side === "in" && i === index));
    const curOut = effectivePorts.outputs.filter((_, i) => !(side === "out" && i === index));
    applyPortsUpdate({ inputs: curIn, outputs: curOut }, ensureEditableDraft());
    if (removed && selectedPort?.side === side && selectedPort.id === removed.id) setSelectedPort(null);
  }, [ensureEditableDraft, effectivePorts, applyPortsUpdate, selectedPort]);

  const handleReorderPortToIndex = useCallback((side: "in" | "out", fromIndex: number, toIndex: number) => {
    const next = reorderPortsToIndex(side, effectivePorts, fromIndex, toIndex);
    if (next) applyPortsUpdate(next, ensureEditableDraft());
  }, [ensureEditableDraft, effectivePorts, applyPortsUpdate]);

  const handleReorderPort = useCallback(
    (side: "in" | "out", index: number, delta: -1 | 1) => handleReorderPortToIndex(side, index, index + delta),
    [handleReorderPortToIndex],
  );

  const handleMovePortSide = useCallback((fromSide: "in" | "out", portId: string, targetIndex?: number) => {
    const moved = movePortAcrossSides(fromSide, portId, effectivePorts, assetKind, targetIndex);
    if (!moved) return;
    applyPortsUpdate(moved.nextPorts, ensureEditableDraft());
    setSelectedPort({ side: moved.dstSide, id: moved.nextId });
  }, [ensureEditableDraft, effectivePorts, assetKind, applyPortsUpdate]);

  // ── 实验室试调值回写为默认值 + 预制室自动排列 ────────────────────────
  const handleApplyLabValuesAsDefaults = useCallback(() => {
    if (Object.keys(previewControlValues).length === 0) {
      interactionStore.notify(pickLocale(locale, "当前没有待回写的试调参数值", "No lab values to apply as defaults"), "info");
      return;
    }
    let updatedCount = 0;
    mutateEditableDraft((prev) => {
      const res = applyLabValuesToPrefabDraft(prev, previewControlValues);
      updatedCount = res.updatedCount;
      return res.prefab;
    });
    if (updatedCount > 0) {
      setPreviewControlValues({});
      interactionStore.notify(pickLocale(locale, `已将 ${updatedCount} 项试调值回写为预制件默认值`, `Applied ${updatedCount} lab value(s) as prefab defaults`), "success");
    }
  }, [previewControlValues, mutateEditableDraft, interactionStore, locale]);

  const handleAutoArrangeChamber = useCallback(() => {
    if (resolveAssetKind(draftRef.current) !== "chamber") return;
    mutateEditableDraft((prev) => autoArrangeChamberNodes(prev));
    setPackFitViewNonce((n) => n + 1);
    interactionStore.notify(pickLocale(locale, "已自动排列子流程内部布局", "Auto-arranged Subflow layout"), "success");
  }, [mutateEditableDraft, interactionStore, locale]);

  // ── 工厂作用域全局快捷键（Capture 阶段优先拦截 Ctrl/Cmd+S 避免泄漏至工作台快照） ──
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      const mod = event.ctrlKey || event.metaKey;
      const lower = event.key.toLowerCase();
      if (mod && !event.altKey && lower === "s") { event.preventDefault(); event.stopPropagation(); void handleSavePrefab(); return; }
      if (isEditableTarget(event.target) || isEditableTarget(document.activeElement)) return;
      if (mod && !event.altKey && lower === "z" && !event.shiftKey) { event.preventDefault(); event.stopPropagation(); handleUndo(); return; }
      if (mod && !event.altKey && ((lower === "z" && event.shiftKey) || lower === "y")) { event.preventDefault(); event.stopPropagation(); handleRedo(); return; }
      if (assetKind !== "node" || mod || event.altKey) return;
      if (lower === "i") { event.preventDefault(); setStageTool("interact"); }
      else if (lower === "e" || lower === "v") { event.preventDefault(); setStageTool("select"); }
      else if (lower === "p") { event.preventDefault(); setStageTool("pen"); }
      else if (lower === "g") { event.preventDefault(); setStageSnapStep((s) => (s === 0.5 ? 1 : 0.5)); }
      else if (lower === "c") { event.preventDefault(); setLabViewMode((m) => (m === "shaded" ? "clay" : m === "clay" ? "split" : "shaded")); }
      else if (event.key === "0") { event.preventDefault(); resetStageViewport(); }
      else if (event.key === "1") { event.preventDefault(); animateOrSetStageZoom(1); }
      else if (event.key === "+" || event.key === "=") { event.preventDefault(); animateOrSetStageZoom(stageZoomRef.current + 0.15); }
      else if (event.key === "-" || event.key === "_") { event.preventDefault(); animateOrSetStageZoom(stageZoomRef.current - 0.15); }
      else if ((event.key === "Delete" || event.key === "Backspace") && selectedPort) {
        const list = selectedPort.side === "in" ? effectivePorts.inputs : effectivePorts.outputs;
        const idx = list.findIndex((p) => p.id === selectedPort.id);
        if (idx >= 0) { event.preventDefault(); handleRemovePort(selectedPort.side, idx); }
      } else if (event.key === "Escape") {
        if (history.isTransactionActive()) { event.preventDefault(); abortDragTx(); return; }
        setStageTool((cur) => (cur === "pen" ? "select" : "interact"));
        setSelectedPort(null);
        setSelectedVertexIndex(null);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [assetKind, handleSavePrefab, handleUndo, handleRedo, resetStageViewport, animateOrSetStageZoom, selectedPort, effectivePorts, handleRemovePort, history, abortDragTx]);

  return {
    props, locale, server, transport, interactionStore, onRefresh, initialPrefabId,
    onClearInitialPrefabId, onPlaceOnCanvas, confirmDialog, allPrefabs, allPrefabIds, filter,
    setFilter, searchQuery, setSearchQuery, categoryFilter, setCategoryFilter, collapsedCategoryGroups,
    setCollapsedCategoryGroups, myPrefabsCollapsed, setMyPrefabsCollapsed, builtinsCollapsed, setBuiltinsCollapsed, inspectorTab, setInspectorTab, iconPickerCategory,
    setIconPickerCategory, draft, setDraft, dirty, setDirty, saving, setSaving, syncingInstances,
    manualIdEdited, setManualIdEdited, selectedPort, setSelectedPort, selectedSubNodeId,
    setSelectedSubNodeId, selectedSubEdgeId, setSelectedSubEdgeId, previewControlValues, setPreviewControlValues,
    showChamberCardPreview, setShowChamberCardPreview, packFitViewNonce, setPackFitViewNonce,
    canvasContextMenu, setCanvasContextMenu, wheelMode,
    stageZoom, setStageZoom, stagePan, setStagePan, stageSpacePanning, setStageSpacePanning,
    stageDraggingPan, setStageDraggingPan, nodeStageRef, stagePanDragRef, stageCameraBridgeRef,
    resetStageViewport, animateOrSetStageZoom,
    anchorDriftOffset, setAnchorDriftOffset, hoveredStagePart, setHoveredStagePart,
    selectedVertexIndex, setSelectedVertexIndex,
    labViewMode, setLabViewMode, labRunState, setLabRunState, labSelected, setLabSelected,
    labExecMode, setLabExecMode, labCollapsed, setLabCollapsed, labShowSimWires, setLabShowSimWires,
    labExtraInPorts, setLabExtraInPorts, labExtraOutPorts, setLabExtraOutPorts,
    labSocketizedParams, setLabSocketizedParams, labRailScroll, setLabRailScroll,
    labExpandedGroups, setLabExpandedGroups, labOverflowOverride, setLabOverflowOverride,
    stageTool, setStageTool, stageSnapStep, setStageSnapStep,
    draftRef, ensureEditableDraft, isBuiltin, isSavedOnServer, assetKind, nodeClass,
    appearanceSpec, nodeClassSpec, exposedControls, effectivePresentation, presentation, effectivePorts,
    activeCapabilities, visibleTabs, instanceCountByPrefabId, activeInstances, outdatedInstances,
    myPrefabs, builtinPrefabs, categoryCounts, categoryChips, draftCategory,
    canUndo: history.canUndo, canRedo: history.canRedo, historyCount: history.historyCount,
    handleUndo, handleRedo, beginDragTx, updateDragTx, commitDragTx, abortDragTx,
    isDragTxActive: history.isTransactionActive,
    confirmDiscardIfDirty, mutateDraft, mutateEditableDraft, updateDefaults, updatePresentation,
    updateExposedControls, selectPrefabFromLibrary, handleCreateNewNode, handleCreateNewChamber,
    handleCreateNewPack, newMenuItems, handleCreateVariant, handleCloneStandalone, handleSavePrefab,
    handlePlaceOnCanvas, handleSyncCanvasInstances, handleArchivePrefab, applyPortsUpdate,
    handleAddPort, handleUpdatePort, handleRemovePort, handleReorderPort, handleReorderPortToIndex,
    handleMovePortSide, handleApplyLabValuesAsDefaults, handleAutoArrangeChamber,
  };
}

export type PrefabFactoryCore = ReturnType<typeof usePrefabFactoryCore>;
