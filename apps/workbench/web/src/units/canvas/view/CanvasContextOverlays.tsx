/**
 * U04 Layer 6 · Collection editor modal, HITL overlay card, focus studio, shortcuts popover, NodeDesignPanel, context menu, command palette, wire-drop menu & empty hint.
 */
import { Suspense, lazy, useEffect, useState } from "react";
import type { FlowCanvasCtx } from "./canvas-ctx-type.ts";
import { type NodeInstance } from "../../../types.ts";
import { syncChamberPorts, isChamberBusUid } from "../../../lib/port-wiring.ts";
import { nextOrientation } from "../../../lib/canvas-prefs.ts";
import { FLOW_NODE_WIDTH, FLOW_NODE_HEIGHT } from "../../../lib/flow-graph.ts";
import { newUid } from "../interaction/canvas-selection.ts";
import { HitlOverlayCard } from "../../../components/HitlOverlayCard.tsx";
import { CanvasCommandPalette } from "../../../components/CanvasCommandPalette.tsx";
import { WireDropQuickMenu } from "../../../components/WireDropQuickMenu.tsx";
import { countLoadedModels } from "../../../api/transport.ts";
import { EmptyCanvasLauncher } from "./EmptyCanvasLauncher.tsx";

const CollectionEditorModal = lazy(() =>
  import("../../../components/CollectionEditorModal.tsx").then((m) => ({ default: m.CollectionEditorModal })),
);
const NodeFocusStudio = lazy(() =>
  import("../../../components/NodeFocusStudio.tsx").then((m) => ({ default: m.NodeFocusStudio })),
);
const NodeDesignPanel = lazy(() =>
  import("../../../components/NodeDesignPanel.tsx").then((m) => ({ default: m.NodeDesignPanel })),
);
const CanvasContextMenu = lazy(() =>
  import("../../../components/CanvasContextMenu.tsx").then((m) => ({ default: m.CanvasContextMenu })),
);
const BlackboardSchemaDrawer = lazy(() =>
  import("./BlackboardSchemaDrawer.tsx").then((m) => ({ default: m.BlackboardSchemaDrawer })),
);
import type { ScenarioStarterId } from "../../../features/graphs/scenario-templates.ts";
import { IconClose, UiIcon } from "../../../components/icons.tsx";
import { pickLocale } from "../../../lib/i18n.ts";
import { formatComboLabel, useShortcutsRegistry, type ShortcutActionId } from "../../../lib/shortcuts-registry.ts";
import { deepMergeConfigField, resolvePrefabDefaults } from "../../../lib/prefab-diff.ts";
import type { CollectionConfig } from "../../../types.ts";
import { resolveNodeWiring } from "../../../lib/wiring-ui.ts";
import { getChamberAtPath, isChamberNode } from "../../../lib/port-wiring.ts";
import { isDesktopApp } from "../../../lib/desktop-bridge.ts";
import { INK, LINE, MUTED, PAPER, SURFACE } from "./canvas-types.ts";

export interface CanvasContextOverlaysProps {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ctx: FlowCanvasCtx;
}

export function CanvasContextOverlays({ ctx }: CanvasContextOverlaysProps) {
  const [blackboardOpen, setBlackboardOpen] = useState(false);
  useEffect(() => {
    const onOpenBb = (): void => setBlackboardOpen((prev) => !prev);
    const onForceOpenBb = (): void => setBlackboardOpen(true);
    const onInsertScenario = (event: Event): void => {
      const id = (event as CustomEvent<{ scenarioId?: ScenarioStarterId }>).detail?.scenarioId;
      if (id) void ctx.insertScenarioMacro(id);
    };
    window.addEventListener("calcite:open-blackboard", onOpenBb);
    window.addEventListener("calcite:force-open-blackboard", onForceOpenBb);
    window.addEventListener("calcite:insert-scenario", onInsertScenario);
    return () => {
      window.removeEventListener("calcite:open-blackboard", onOpenBb);
      window.removeEventListener("calcite:force-open-blackboard", onForceOpenBb);
      window.removeEventListener("calcite:insert-scenario", onInsertScenario);
    };
  }, [ctx.insertScenarioMacro]);
  const shortcuts = useShortcutsRegistry();
  const keyLabel = (id: ShortcutActionId): string => {
    const raw = shortcuts.getBinding(id);
    return raw ? formatComboLabel(raw) : pickLocale(ctx.locale, "未绑定", "Unbound");
  };
  const {
    collectionEditorUid,
    setCollectionEditorUid,
    mediaTicket,
    activeTopology,
    prefabsById,
    prefabsMap,
    inChamber,
    mutateActiveChamber,
    applyOps,
    interactionStore,
    extractCollectionItem,
    visibleGate,
    gateNodeLabel,
    answerGate,
    inter,
    props,
    server,
    topology,
    mode,
    shortcutsOpen,
    setShortcutsOpen,
    locale,
    editingDesignNodeUid,
    setEditingDesignNodeUid,
    applyWiringOps,
    chamberPath,
    setChamberPath,
    activeLayoutNodes,
    layoutStore,
    setActiveTopology,
    contextMenu,
    setContextMenu,
    deleteNodesByIds,
    deleteEdgeById,
    pinNode,
    resetNodeSession,
    toggleCollapseNode,
    quickRunNode,
    toggleBypassSelectedNodes,
    toggleMuteSelectedNodes,
    confirmDialog,
    createGroupFromSelection,
    wrapSelectedIntoChamber,
    saveSelectionAsPack,
    saveSelectionAsChamberPrefab,
    addChamberBusPin,
    removeChamberBusPin,
    pruneUnwiredChamberBusPins,
    addRelayPairAt,
    insertRerouteOnEdge,
    splitEdgeToRelayPair,
    focusNodeCenterByUid,
    setLibraryOpen,
    setCmdPaletteOpen,
    cmdPaletteOpen,
    cmdPaletteSpawnPos,
    setCmdPaletteSpawnPos,
    commandPaletteNodes,
    handleCommandPaletteSpawn,
    handleExecuteCommand,
    insertScenarioMacro,
    wireDropMenu,
    setWireDropMenu,
    prefabs,
    handleWireDropSelectPrefab,
    nodes,
    desktopApp,
    spawnChildCommander,
    spawnChildWorker,
    setFetchingWebNodeUids,
    fetchWebSourceNode,
    resolveMediaUrl,
    onRefresh,
    setGateDismissed,
    transport,
    displayNodesCount,
    openPaletteAtClientPoint,
    patchNodeConfigInline,
    handleUpdateExposedControl,
    clipboardRef,
    createNodeAtPoint,
    fitCanvasView,
    autoLayout,
    zoomTo,
    getNode,
    propsRef,
  wheelMode,
  built,
  prefabsByIdRef,
  localeRef,
  fitCanvasViewRef,
  flowNodes,
  focusNodeInViewport,
} = ctx;
  void setActiveTopology;
  void setFetchingWebNodeUids;
  void onRefresh;
  void setGateDismissed;
  void displayNodesCount;
  void openPaletteAtClientPoint;
  void patchNodeConfigInline;
  void handleUpdateExposedControl;
  void clipboardRef;
  void createNodeAtPoint;
  void fitCanvasView;
  void autoLayout;
  void zoomTo;
  void getNode;
  void resolveMediaUrl;
  void desktopApp;
  void spawnChildCommander;
  void spawnChildWorker;
  void fetchWebSourceNode;
  void activeLayoutNodes;
  void transport;
  void mutateActiveChamber;
  void applyOps;
  void inChamber;
  void setChamberPath;
  void chamberPath;
  void prefabsMap;
  void getChamberAtPath;
  void isChamberNode;
  void resolveNodeWiring;
  void resolvePrefabDefaults;
  void isDesktopApp;
  return (
    <Suspense fallback={null}>
      {collectionEditorUid && (() => {
        const node = activeTopology.nodes[collectionEditorUid];
        if (!node) return null;
        const prefab = node.prefabId ? prefabsMap.get(node.prefabId) : undefined;
        const defaults = prefab?.defaults?.collection;
        if (!defaults && !node.overrides.collection) return null;
        const merged = deepMergeConfigField(defaults ?? {}, node.overrides.collection ?? {}) as CollectionConfig;
        return (
          <CollectionEditorModal
            open
            nodeUid={node.uid}
            nodeLabel={String(node.overrides.label ?? prefab?.name ?? node.uid)}
            collection={merged}
            transport={transport}
            baseUrl={server.connection.baseUrl}
            mediaTicket={mediaTicket ?? undefined}
            onClose={() => setCollectionEditorUid(null)}
            onSave={async (collection) => {
              const message = `更新集合 ${String(node.overrides.label ?? prefab?.name ?? node.uid)}`;
              // 子流程内编辑必须写当前层 inlineGraph；applyOps 面向根产线，会把内层 uid 当成未知节点。
              const ok = inChamber
                ? await mutateActiveChamber((ctx) => {
                    const current = ctx.graph.nodes[node.uid];
                    if (!current) return { graph: ctx.graph };
                    return {
                      graph: {
                        ...ctx.graph,
                        nodes: {
                          ...ctx.graph.nodes,
                          [node.uid]: {
                            ...current,
                            overrides: { ...current.overrides, collection },
                          },
                        },
                      },
                    };
                  }, message)
                : await applyOps(
                    [{ op: "patch_node_overrides", uid: node.uid, patch: { collection } }],
                    message,
                  );
              return ok;
            }}
          />
        );
      })()}
      {/* 运行中就地人机交互 */}
      {visibleGate && (
        <div
          style={{
            position: "absolute",
            left: "50%",
            bottom: 18,
            transform: "translateX(-50%)",
            zIndex: 28,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            gap: 4,
          }}
        >
          <HitlOverlayCard gate={visibleGate} nodeLabel={gateNodeLabel} onSubmit={answerGate} />
          <button
            type="button"
            onClick={() => setGateDismissed(visibleGate.id)}
            style={{ border: "none", background: "transparent", color: MUTED, fontSize: 9.5, cursor: "pointer" }}
          >
            {pickLocale(locale, "稍后处理", "Later")}
          </button>
        </div>
      )}

      {/* 聚焦工作室（画布内全屏覆层，白卡 + 暖石边框） */}
      {inter.focusNodeUid && (
        <NodeFocusStudio
          server={server}
          topology={topology}
          prefabs={prefabs}
          transport={transport}
          interactionStore={interactionStore}
          onRefresh={() => propsRef.current.onRefresh()}
          onOpenSettings={() => interactionStore.setSection("settings")}
        />
      )}

      {/* Wave 14：按 ? 呼出的极简画布快捷键速查浮卡（实时同步自定义键位） */}
      {shortcutsOpen && (
        <div
          className="nodrag nopan"
          data-testid="canvas-shortcuts-popover"
          style={{
            position: "absolute",
            left: 16,
            bottom: 108,
            width: 320,
            padding: "12px 14px",
            borderRadius: 12,
            background: SURFACE,
            border: "1px solid var(--border-strong)",
            boxShadow: "var(--node-shadow-hover)",
            color: INK,
            zIndex: 70,
            fontSize: 11.5,
            display: "grid",
            gap: 6,
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <strong style={{ fontSize: 12, color: INK }}>{pickLocale(locale, "画布键鼠操作速查", "Canvas Shortcuts")}</strong>
            <button type="button" className="btn tiny ghost" onClick={() => setShortcutsOpen(false)}><IconClose size={11} /></button>
          </div>
          {[
            [`${keyLabel("global.commandPalette")} / ${pickLocale(locale, "双击空白", "Double-click")}`, pickLocale(locale, "命令面板 / 原地快速创建节点", "Command palette / Quick create")],
            [pickLocale(locale, "拖线放空地", "Drop wire on canvas"), pickLocale(locale, "按端口类型推荐节点并自动连线", "Create & wire compatible node")],
            [`${keyLabel("node.toggleBypass")} (${pickLocale(locale, "选中节点", "Selected")})`, pickLocale(locale, "旁路 / 恢复所选节点（连线直通）", "Toggle bypass on selected nodes")],
            [pickLocale(locale, "左键单击 / 拖拽", "Click / Drag"), pickLocale(locale, "选中或移动节点（空白处拖拽拉框多选）", "Select or move (drag blank to box-select)")],
            [pickLocale(locale, "双击节点 / 属性按钮", "Double-click node"), pickLocale(locale, "打开右侧节点属性栏", "Open node inspector")],
            [pickLocale(locale, "中键拖拽 / Space+左键", "Middle drag / Space"), pickLocale(locale, "抓手平移画布", "Pan canvas")],
            [pickLocale(locale, "鼠标滚轮", "Mouse Wheel"), wheelMode === "pan" ? pickLocale(locale, "平移画布（可在设置切回滚轮缩放）", "Pan canvas (switchable in Settings)") : pickLocale(locale, `缩放画布（${keyLabel("canvas.fitView")} 适配整条产线）`, `Zoom canvas (${keyLabel("canvas.fitView")} to fit)`)],
            [pickLocale(locale, "方向键 / Shift+方向键", "Arrows / Shift+Arrows"), pickLocale(locale, "8px / 32px 微调选中节点", "Nudge selected nodes 8px / 32px")],
            [`${keyLabel("node.undo")} / ${keyLabel("node.redo")}`, pickLocale(locale, "撤销 / 重做", "Undo / Redo")],
            [`${keyLabel("node.selectAll")} / ${keyLabel("node.copy")} / ${keyLabel("node.paste")} / ${keyLabel("node.duplicate")}`, pickLocale(locale, "全选 / 复制 / 粘贴 / 克隆", "Select all / Copy / Paste / Duplicate")],
            [`${keyLabel("node.delete")} / ${keyLabel("node.rotatePorts")}`, pickLocale(locale, "删除选中 / 旋转端口 90°", "Delete selected / Rotate ports 90°")],
            [`${keyLabel("global.toggleEditor")} / ${keyLabel("global.toggleAssistant")}`, pickLocale(locale, "大窗编辑器 / AI 助手", "Full editor / AI Assistant")],
          ].map(([k, desc]) => (
            <div key={k} style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
              <span className="mono" style={{ fontSize: 10.5, color: "color-mix(in oklab, var(--accent, var(--primary-bg)) 55%, var(--text-1))", fontWeight: 700 }}>{k}</span>
              <span style={{ color: MUTED, textAlign: "right" }}>{desc}</span>
            </div>
          ))}
          <div style={{ borderTop: "1px dashed var(--line)", paddingTop: 6, marginTop: 2, display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
            <span className="hint" style={{ margin: 0, fontSize: 10.5 }}>
              {shortcuts.customCount > 0
                ? pickLocale(locale, `已应用 ${shortcuts.customCount} 项自定义键位`, `${shortcuts.customCount} custom binding(s) active`)
                : pickLocale(locale, "所有按键均为出厂默认", "Default bindings active")}
            </span>
            <button
              type="button"
              className="btn tiny"
              data-testid="canvas-shortcuts-customize-btn"
              onClick={() => {
                setShortcutsOpen(false);
                interactionStore.setSection("settings", "habits");
                window.dispatchEvent(new CustomEvent("calcite:settings-tab", { detail: { tab: "habits", subpage: "shortcuts" } }));
              }}
              style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
            >
              <UiIcon name="keyboard" size={11} />
              <span>{pickLocale(locale, "自定义快捷键", "Customize")}</span>
            </button>
          </div>
        </div>
      )}

      {/* Wave 13：右键「编辑节点（外观 / 大小 / 端口）」专属设计浮板 */}
      {mode === "studio" && editingDesignNodeUid && (() => {
        const designFlowNode = built.nodes.find((n) => n.id === editingDesignNodeUid);
        const rawNode = activeTopology.nodes[editingDesignNodeUid];
        if (!designFlowNode || !rawNode) return null;
        return (
          <NodeDesignPanel
            nodeUid={editingDesignNodeUid}
            label={designFlowNode.data.label}
            primitive={rawNode.primitive}
            prefabId={rawNode.prefabId}
            layoutEntry={activeLayoutNodes[editingDesignNodeUid]}
            currentWidth={designFlowNode.width}
            currentHeight={designFlowNode.height}
            currentShape={designFlowNode.data.shape}
            currentOrientation={designFlowNode.data.orientation}
            currentPorts={designFlowNode.data.ports}
            onUpdatePresentation={(patch) => {
              if (inChamber) {
                void mutateActiveChamber((ctx) => {
                  const prevEntry = ctx.layout?.nodes[editingDesignNodeUid] ?? {
                    x: designFlowNode.position.x,
                    y: designFlowNode.position.y,
                    w: designFlowNode.width,
                    h: designFlowNode.height,
                  };
                  const nextEntry = { ...prevEntry, ...patch };
                  const nextLayout = ctx.layout
                    ? { ...ctx.layout, nodes: { ...ctx.layout.nodes, [editingDesignNodeUid]: nextEntry } }
                    : { schemaVersion: 1 as const, graphId: ctx.graph.id, nodes: { [editingDesignNodeUid]: nextEntry } };
                  return { graph: ctx.graph, layout: nextLayout };
                }, `调整子流程内 ${designFlowNode.data.label} 外观`);
                return;
              }
              layoutStore.setNodePresentation(editingDesignNodeUid, patch, { persist: true });
            }}
            onSavePorts={async (ports) => {
              if (inChamber) {
                const ok = await mutateActiveChamber((ctx) => {
                  const target = ctx.graph.nodes[editingDesignNodeUid];
                  if (!target) return { graph: ctx.graph, layout: ctx.layout };
                  const nextOverrides = { ...target.overrides };
                  if (ports) nextOverrides.ports = ports;
                  else delete nextOverrides.ports;
                  let patched: NodeInstance = { ...target, overrides: nextOverrides };
                  const patchedInherited = patched.prefabId
                    ? resolvePrefabDefaults(patched.prefabId, prefabsByIdRef.current).defaults
                    : undefined;
                  const patchedConfig = patchedInherited ? { ...patchedInherited, ...patched.overrides } : undefined;
                  if (isChamberNode(patched, patchedConfig)) {
                    patched = syncChamberPorts(patched, "outer_to_inner", prefabsByIdRef.current);
                  }
                  return {
                    graph: { ...ctx.graph, nodes: { ...ctx.graph.nodes, [editingDesignNodeUid]: patched } },
                    layout: ctx.layout,
                  };
                }, ports ? `更新子流程内 ${designFlowNode.data.label} 自定义接口` : `恢复子流程内 ${designFlowNode.data.label} 默认接口`);
                if (ok) {
                  interactionStore.notify(
                    ports
                      ? pickLocale(localeRef.current, "已更新自定义接口", "Updated custom ports")
                      : pickLocale(localeRef.current, "已恢复默认接口", "Restored default ports"),
                    "success",
                  );
                }
                return;
              }
              const ok = await applyOps(
                [
                  {
                    op: "patch_node_overrides",
                    uid: editingDesignNodeUid,
                    patch: ports ? { ports } : {},
                    ...(ports ? {} : { unsetFields: ["ports"] }),
                  },
                ],
                ports ? `更新节点 ${designFlowNode.data.label} 自定义接口` : `恢复节点 ${designFlowNode.data.label} 默认接口`,
              );
              if (ok) {
                interactionStore.notify(
                  ports
                    ? pickLocale(localeRef.current, "已更新自定义接口", "Updated custom ports")
                    : pickLocale(localeRef.current, "已恢复默认接口", "Restored default ports"),
                  "success",
                );
              }
            }}
            onClose={() => setEditingDesignNodeUid(null)}
          />
        );
      })()}

      {/* W8-2 朴实干净的上下文右键菜单 */}
      {contextMenu && (
        <CanvasContextMenu
          target={contextMenu}
        onClose={() => setContextMenu(null)}
        onQuickAddNode={(prefabId, flowPoint) => {
          const prefab = prefabs.find((item) => item.id === prefabId);
          if (prefab) void createNodeAtPoint(prefab, flowPoint);
        }}
        onAutoLayout={autoLayout}
        onFitView={() => fitCanvasView({ duration: 240 })}
        onOpenInspector={(nodeUid) => propsRef.current.onOpenInspector?.(nodeUid, isChamberBusUid(nodeUid) ? "io" : undefined)}
        onOpenEdgeInspector={(edgeId) => propsRef.current.onOpenEdgeInspector?.(edgeId)}
        onAddChamberPin={(side) => void addChamberBusPin(side)}
        onPruneUnwiredChamberPins={(side) => void pruneUnwiredChamberBusPins(side)}
        onEnterChamber={(nodeUid) => {
          setEditingDesignNodeUid(null);
          interactionStore.selectNode(null);
          setChamberPath((prev) => [...prev, nodeUid]);
          setTimeout(() => fitCanvasViewRef.current({ duration: 180 }), 60);
        }}
        onWrapSelectionIntoChamber={(nodeUid) => void wrapSelectedIntoChamber(nodeUid)}
        onSaveSelectionAsPack={(nodeUid) => void saveSelectionAsPack(nodeUid)}
        onSaveSelectionAsChamberPrefab={(nodeUid) => void saveSelectionAsChamberPrefab(nodeUid)}
        onOpenEditor={(nodeUid) => propsRef.current.onOpenEditor?.(nodeUid)}
        onAskAssistant={(nodeUid) => {
          const open = propsRef.current.onOpenAssistant;
          if (!open) {
            interactionStore.notify(
              pickLocale(localeRef.current, "当前页面暂不可用 AI 助手", "AI Assistant is unavailable on this page"),
              "info",
            );
            return;
          }
          if (nodeUid) {
            interactionStore.selectNode(nodeUid);
            const matched = flowNodes.find((n) => n.id === nodeUid);
            const fallbackLabel = String(activeTopology?.nodes[nodeUid]?.overrides.label ?? nodeUid);
            const label = (matched?.data.label?.trim() || fallbackLabel).trim();
            open(`@${label} `);
          } else {
            open();
          }
        }}
        onAnnotateNodeImage={(nodeUid) => {
          const matched = flowNodes.find((n) => n.id === nodeUid);
          if (matched && matched.type === "calcite" && matched.data.mediaPreviewUrl) {
            propsRef.current.onAnnotateNodeImage?.({
              nodeUid,
              imageUrl: matched.data.mediaPreviewUrl,
              title: matched.data.label,
            });
          } else {
            propsRef.current.onOpenEditor?.(nodeUid);
          }
        }}
        onEditNodeDesign={(nodeUid) => {
          interactionStore.selectNode(nodeUid);
          setEditingDesignNodeUid(nodeUid);
          interactionStore.notify(
            pickLocale(
              localeRef.current,
              "已进入外观与接口编辑模式：可拖拽四角调大小，并在右侧面板调整外观与接口",
              "Entered appearance & ports edit mode: drag corners to resize or edit in the right panel",
            ),
            "info",
          );
        }}
        onFocusNode={(nodeUid) => interactionStore.openFocusNode(nodeUid)}
        onQuickRunNode={(nodeUid) => void quickRunNode(nodeUid)}
        onResetSession={(nodeUid) => void resetNodeSession(nodeUid)}
        onToggleCollapse={(nodeUid) => toggleCollapseNode(nodeUid)}
        onCreateGroup={(nodeUid) => createGroupFromSelection(nodeUid)}
        onRotatePorts={(nodeUid) => {
          if (inChamber) {
            const current = activeLayoutNodes[nodeUid]?.orientation ?? 0;
            const next = nextOrientation(current);
            void mutateActiveChamber((ctx) => {
              const prevEntry = ctx.layout?.nodes[nodeUid] ?? { x: 120, y: 140, w: FLOW_NODE_WIDTH, h: FLOW_NODE_HEIGHT };
              const nextLayout = ctx.layout
                ? { ...ctx.layout, nodes: { ...ctx.layout.nodes, [nodeUid]: { ...prevEntry, orientation: next } } }
                : { schemaVersion: 1 as const, graphId: ctx.graph.id, nodes: { [nodeUid]: { ...prevEntry, orientation: next } } };
              return { graph: ctx.graph, layout: nextLayout };
            }, `旋转子流程内端口朝向至 ${next}°`);
            interactionStore.notify(
              pickLocale(localeRef.current, `端口朝向已旋转至 ${next}°`, `Port orientation rotated to ${next}°`),
              "info",
            );
            return;
          }
          const current = layoutStore.getSnapshot().nodes[nodeUid]?.orientation ?? 0;
          const next = nextOrientation(current);
          layoutStore.setNodePresentation(nodeUid, { orientation: next }, { persist: true });
          interactionStore.notify(
            pickLocale(localeRef.current, `端口朝向已旋转至 ${next}°`, `Port orientation rotated to ${next}°`),
            "info",
          );
        }}
        onRotateNode={(nodeUid) => {
          if (inChamber) {
            const current = activeLayoutNodes[nodeUid]?.orientation ?? 0;
            const next = nextOrientation(current);
            void mutateActiveChamber((ctx) => {
              const prevEntry = ctx.layout?.nodes[nodeUid] ?? { x: 120, y: 140, w: FLOW_NODE_WIDTH, h: FLOW_NODE_HEIGHT };
              const nextLayout = ctx.layout
                ? { ...ctx.layout, nodes: { ...ctx.layout.nodes, [nodeUid]: { ...prevEntry, orientation: next } } }
                : { schemaVersion: 1 as const, graphId: ctx.graph.id, nodes: { [nodeUid]: { ...prevEntry, orientation: next } } };
              return { graph: ctx.graph, layout: nextLayout };
            }, `旋转子流程内端口朝向至 ${next}°`);
            interactionStore.notify(
              pickLocale(localeRef.current, `端口朝向已旋转至 ${next}°`, `Port orientation rotated to ${next}°`),
              "info",
            );
            return;
          }
          const current = layoutStore.getSnapshot().nodes[nodeUid]?.orientation ?? 0;
          const next = nextOrientation(current);
          layoutStore.setNodePresentation(nodeUid, { orientation: next }, { persist: true });
          interactionStore.notify(
            pickLocale(localeRef.current, `端口朝向已旋转至 ${next}°`, `Port orientation rotated to ${next}°`),
            "info",
          );
        }}
        onChangeNodeShape={(nodeUid, shape) => {
          if (inChamber) {
            void mutateActiveChamber((ctx) => {
              const prevEntry = ctx.layout?.nodes[nodeUid] ?? { x: 120, y: 140, w: FLOW_NODE_WIDTH, h: FLOW_NODE_HEIGHT };
              const patch = shape === "compact" ? { shape, w: 220, h: 76 } : { shape };
              const nextLayout = ctx.layout
                ? { ...ctx.layout, nodes: { ...ctx.layout.nodes, [nodeUid]: { ...prevEntry, ...patch } } }
                : { schemaVersion: 1 as const, graphId: ctx.graph.id, nodes: { [nodeUid]: { ...prevEntry, ...patch } } };
              return { graph: ctx.graph, layout: nextLayout };
            }, "切换子流程内卡片样式");
            interactionStore.notify(pickLocale(localeRef.current, "已切换卡片样式", "Switched card style"), "info");
            return;
          }
          layoutStore.setNodePresentation(
            nodeUid,
            shape === "compact" ? { shape, w: 220, h: 76 } : { shape },
            { persist: true },
          );
          interactionStore.notify(pickLocale(localeRef.current, "已切换卡片样式", "Switched card style"), "info");
        }}
        onTogglePin={(nodeUid) => void pinNode(nodeUid)}
        onToggleBypass={(nodeUid) => {
          const curSel = interactionStore.getSnapshot().selectedNodeUids.filter((id) => !isChamberBusUid(id));
          const targetUids = curSel.includes(nodeUid) && curSel.length > 1 ? curSel : [nodeUid];
          void toggleBypassSelectedNodes(targetUids);
        }}
        onToggleMute={(nodeUid) => {
          const curSel = interactionStore.getSnapshot().selectedNodeUids.filter((id) => !isChamberBusUid(id));
          const targetUids = curSel.includes(nodeUid) && curSel.length > 1 ? curSel : [nodeUid];
          void toggleMuteSelectedNodes(targetUids);
        }}
        onDuplicateNode={(nodeUid) => {
          const orig = activeTopology.nodes[nodeUid];
          if (!orig) return;
          const pos = activeLayoutNodes[nodeUid] ?? { x: 120, y: 140, w: FLOW_NODE_WIDTH, h: FLOW_NODE_HEIGHT };
          const copyUid = `${nodeUid}_copy_${newUid("n").split("_")[1]}`;
          if (inChamber) {
            const copyNode: NodeInstance = {
              ...structuredClone(orig),
              uid: copyUid,
              lifecycle: "active",
            };
            void mutateActiveChamber((ctx) => {
              const nextLayout = ctx.layout
                ? { ...ctx.layout, nodes: { ...ctx.layout.nodes, [copyUid]: { ...pos, x: pos.x + 40, y: pos.y + 40 } } }
                : { schemaVersion: 1 as const, graphId: ctx.graph.id, nodes: { [copyUid]: { ...pos, x: pos.x + 40, y: pos.y + 40 } } };
              return {
                graph: { ...ctx.graph, nodes: { ...ctx.graph.nodes, [copyUid]: copyNode } },
                layout: nextLayout,
              };
            }, `复制子流程内 ${nodeUid}`).then((ok) => {
              if (ok) interactionStore.selectNode(copyUid);
            });
            return;
          }
          const prefab = orig.prefabId ? prefabs.find((p) => p.id === orig.prefabId) : undefined;
          const op = prefab
            ? { op: "instantiate_prefab", prefabId: prefab.id, uid: copyUid, overrides: orig.overrides }
            : { op: "add_custom_node", uid: copyUid, primitive: orig.primitive, config: orig.overrides };
          layoutStore.setNodePosition(copyUid, pos.x + 40, pos.y + 40, { persist: true });
          void layoutStore.flush().then(() =>
            applyOps([op], `复制节点 ${nodeUid}`).then((ok) => {
              if (!ok) {
                layoutStore.removeNode(copyUid, { persist: true });
                void layoutStore.flush();
                return;
              }
              interactionStore.selectNode(copyUid);
            }),
          );
        }}
        onDeleteNode={(nodeUid) => {
          const curSel = interactionStore.getSnapshot().selectedNodeUids.filter((id) => !isChamberBusUid(id));
          const targetUids = curSel.includes(nodeUid) && curSel.length > 1 ? curSel : [nodeUid];
          void deleteNodesByIds(targetUids, "右键删除");
        }}
        onUpdateEdgeKind={(edgeId, kind) => {
          if (inChamber) {
            void mutateActiveChamber((ctx) => {
              const cur = ctx.graph.edges[edgeId];
              if (!cur) return { graph: ctx.graph, layout: ctx.layout };
              return {
                graph: { ...ctx.graph, edges: { ...ctx.graph.edges, [edgeId]: { ...cur, kind } } },
                layout: ctx.layout,
              };
            }, `修改子流程内连线为 ${kind}`);
            return;
          }
          void applyOps([{ op: "update_edge", id: edgeId, patch: { kind } }], `修改连线为 ${kind}`);
        }}
        onDeleteEdge={(edgeId) => {
          void deleteEdgeById(edgeId);
        }}
        onQuickAddRelayPair={(flowPoint) => {
          void addRelayPairAt(flowPoint);
        }}
        onInsertRerouteOnEdge={(edgeId) => {
          void insertRerouteOnEdge(edgeId);
        }}
        onSplitEdgeToRelayPair={(edgeId) => {
          void splitEdgeToRelayPair(edgeId);
        }}
      />
      )}

      {/* P1-A：Ctrl+K / 双击空白快速命令面板 */}
      {cmdPaletteOpen && (
        <Suspense fallback={null}>
          <CanvasCommandPalette
            open={cmdPaletteOpen}
            prefabs={prefabs}
            nodes={commandPaletteNodes}
            spawnFlowPos={cmdPaletteSpawnPos}
            onClose={() => {
              setCmdPaletteOpen(false);
              setCmdPaletteSpawnPos(null);
            }}
            onSpawnPrefab={handleCommandPaletteSpawn}
            onFocusNode={focusNodeInViewport}
            onExecuteCommand={handleExecuteCommand}
          />
        </Suspense>
      )}

      {/* P1-A：拖线放空白画布快速创建兼容节点并连线 */}
      {wireDropMenu && (
        <WireDropQuickMenu
          open={true}
          clientX={wireDropMenu.clientX}
          clientY={wireDropMenu.clientY}
          fromHandleType={wireDropMenu.fromHandleType}
          portDataType={wireDropMenu.portDataType}
          sourceNodeLabel={wireDropMenu.sourceNodeLabel}
          prefabs={prefabs}
          onSelectPrefab={(prefab) => void handleWireDropSelectPrefab(prefab)}
          onClose={() => setWireDropMenu(null)}
        />
      )}

      {/* UX-P2-1：状态黑板 Schema 声明抽屉 */}
      {!inChamber && blackboardOpen && (
        <Suspense fallback={null}>
          <BlackboardSchemaDrawer
            open={blackboardOpen}
            topology={activeTopology}
            locale={locale}
            onClose={() => setBlackboardOpen(false)}
            onApplyOps={applyOps}
          />
        </Suspense>
      )}

      {/* UX-P2-2：交互式空画布场景一键起跑器 */}
      {built.nodes.length === 0 && mode === "studio" && (
        <EmptyCanvasLauncher
          locale={locale}
          inChamber={inChamber}
          loadedModelCount={countLoadedModels(ctx.server.models)}
          onInsertScenario={(scenarioId) => insertScenarioMacro(scenarioId)}
          onOpenNodeLibrary={() => setLibraryOpen(true)}
          onOpenCommandPalette={() => {
            setCmdPaletteSpawnPos(null);
            setCmdPaletteOpen(true);
          }}
          onOpenAssistant={propsRef.current.onOpenAssistant ? () => propsRef.current.onOpenAssistant?.() : undefined}
        />
      )}

      {confirmDialog.dialog}
    </Suspense>
  );
}
