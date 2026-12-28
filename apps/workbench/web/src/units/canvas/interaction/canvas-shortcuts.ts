/**
 * U04 Layer 4 · Desktop-grade canvas keyboard shortcuts (Space pan, Undo/Redo, Ctrl+K, Ctrl+B, Delete, Esc, ?).
 */
import type { FlowCanvasCtx } from "../view/canvas-ctx-type.ts";
import { isChamberBusUid } from "../../../lib/port-wiring.ts";
import { nextOrientation } from "../../../lib/canvas-prefs.ts";
import { matchesShortcut } from "../../../lib/shortcuts-registry.ts";
import { useEffect } from "react";
import { FLOW_NODE_HEIGHT, FLOW_NODE_WIDTH } from "../../../lib/flow-graph.ts";
import { pickLocale } from "../../../lib/i18n.ts";
import type { LayoutEntry } from "../../../types.ts";
import { newUid } from "./canvas-selection.ts";
import {
  applySubgraphPasteToChamber,
  planSubgraphPaste,
  readSubgraphClipboard,
  serializeSubgraphSelection,
  writeSubgraphClipboard,
} from "./subgraph-clipboard.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function useCanvasShortcuts(ctx: FlowCanvasCtx): void {
  const {
    editingDesignNodeUid,
    interactionStore,
    layoutStore,
    mode,
    prefabs,
    topology,
    transport,
    zoomIn,
    zoomOut,
    propsRef,
    localeRef,
    activeTopologyRef,
    chamberPathRef,
    mutateActiveChamberRef,
    clipboardRef,
    toggleBypassSelectedRef,
    deleteNodesRef,
    deleteEdgeRef,
    onRefresh,
    setSpacePanning,
    setCmdPaletteSpawnPos,
    setCmdPaletteOpen,
    setShortcutsOpen,
    setContextMenu,
    setWireDropMenu,
    libraryOpen,
    setLibraryOpen,
    setQuickRunOpen,
    fitCanvasViewRef,
    setChamberTestPopoverOpen,
  setEditingDesignNodeUid,
  applyOpsRef,
  setMiddlePanning,
} = ctx;

  // Wave 14：专业桌面级画布键盘快捷键（输入框 / CodeMirror / Excalidraw 聚焦时自动让路，绝不误触）。
  useEffect(() => {
    const isEditableFocus = (el: HTMLElement | null): boolean =>
      Boolean(
        el &&
          (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) ||
            el.isContentEditable ||
            el.closest(".cm-content") ||
            el.closest(".excalidraw") ||
            el.closest(".editor-modal-overlay") ||
            el.closest(".editor-wb-surface") ||
            el.closest(".editor-workbench-surface") ||
            el.closest(".ide-editor-pane") ||
            el.closest(".monaco-editor") ||
            el.closest(".tiptap-shell") ||
            el.closest(".afm-backdrop") ||
            el.closest(".assistant-drawer") ||
            el.closest(".assistant-control-panel") ||
            el.closest(".ide-sidebar-pane") ||
            el.closest(".bottom-console")),
      );

    const onKeyDown = (event: KeyboardEvent): void => {
      const target = event.target as HTMLElement | null;
      const activeEl = typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null;
      const key = event.key.toLowerCase();

      if (key === "escape" && !event.isComposing && event.keyCode !== 229 && libraryOpen) {
        event.preventDefault();
        setLibraryOpen(false);
        return;
      }

      if (event.isComposing || event.keyCode === 229) return;
      if (isEditableFocus(target) || isEditableFocus(activeEl)) return;

      // Space 按住进入临时平移模式（兼容无中键的笔记本触控板）
      if (event.code === "Space" && !event.repeat && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault();
        setSpacePanning(true);
        return;
      }

      if (key === "escape") {
        setContextMenu(null);
        setShortcutsOpen(false);
        setChamberTestPopoverOpen(false);
        setCmdPaletteOpen(false);
        setWireDropMenu(null);
        setLibraryOpen(false);
        setQuickRunOpen(false);
        if (editingDesignNodeUid) setEditingDesignNodeUid(null);
        else {
          interactionStore.selectNode(null);
          interactionStore.selectEdge(null);
        }
        return;
      }

      if (matchesShortcut(event, "node.undo")) {
        event.preventDefault();
        void (async () => {
          const undoneTopo = await propsRef.current.onUndoTopology?.();
          if (!undoneTopo) {
            const undoneLayout = layoutStore.undoLastLayoutBatch();
            if (undoneLayout) {
              interactionStore.notify(
                pickLocale(localeRef.current, "已撤销上一步画布布局调整", "Undid last canvas layout change"),
                "info",
              );
            }
          }
        })();
        return;
      }

      if (matchesShortcut(event, "node.redo")) {
        event.preventDefault();
        void (async () => {
          const redoneTopo = await propsRef.current.onRedoTopology?.();
          if (!redoneTopo) {
            const redoneLayout = layoutStore.redoLastLayoutBatch();
            if (redoneLayout) {
              interactionStore.notify(
                pickLocale(localeRef.current, "已重做画布布局调整", "Redid canvas layout change"),
                "info",
              );
            }
          }
        })();
        return;
      }

      if (matchesShortcut(event, "canvas.toggleHelp")) {
        event.preventDefault();
        setShortcutsOpen((v) => !v);
        return;
      }

      if (matchesShortcut(event, "canvas.fitView")) {
        event.preventDefault();
        fitCanvasViewRef.current({ duration: 240 });
        return;
      }

      if (matchesShortcut(event, "canvas.zoomIn")) {
        event.preventDefault();
        void zoomIn({ duration: 160 });
        return;
      }
      if (matchesShortcut(event, "canvas.zoomOut")) {
        event.preventDefault();
        void zoomOut({ duration: 160 });
        return;
      }

      if (matchesShortcut(event, "node.selectAll")) {
        event.preventDefault();
        const allIds = Object.values(activeTopologyRef.current.nodes)
          .filter((n) => n.lifecycle === "active" && !isChamberBusUid(n.uid))
          .map((n) => n.uid);
        if (allIds.length > 0) {
          const allSet = new Set(allIds);
          ctx.setNodes?.((prev) =>
            prev.map((n) =>
              n.type === "calcite" || n.type === "wiring"
                ? { ...n, selected: allSet.has(n.id) }
                : n,
            ),
          );
          interactionStore.setSelectedNodes(allIds);
          interactionStore.notify(
            pickLocale(localeRef.current, `已全选 ${allIds.length} 个节点`, `Selected all ${allIds.length} nodes`),
            "info",
          );
        }
        return;
      }

      const selIds = interactionStore.getSnapshot().selectedNodeUids;
      const selEdge = interactionStore.getSnapshot().selectedEdgeId;

      // 方向键 8px / Shift+方向键 32px 微调选中节点
      if (selIds.length > 0 && ["arrowup", "arrowdown", "arrowleft", "arrowright"].includes(key)) {
        event.preventDefault();
        const step = event.shiftKey ? 32 : 8;
        const dx = key === "arrowleft" ? -step : key === "arrowright" ? step : 0;
        const dy = key === "arrowup" ? -step : key === "arrowdown" ? step : 0;
        layoutStore.moveNodesDelta(selIds, dx, dy, { snap: false, persist: true, recordUndo: true });
        return;
      }

      // 旋转选中节点端口 90°（默认 R）
      if (matchesShortcut(event, "node.rotatePorts") && selIds.length > 0 && mode === "studio") {
        event.preventDefault();
        for (const uid of selIds) {
          const cur = layoutStore.getSnapshot().nodes[uid]?.orientation ?? 0;
          layoutStore.setNodePresentation(uid, { orientation: nextOrientation(cur) }, { persist: true });
        }
        interactionStore.notify(
          pickLocale(
            localeRef.current,
            `已将 ${selIds.length} 个节点端口顺时针旋转 90°`,
            `Rotated ports 90° clockwise on ${selIds.length} node(s)`,
          ),
          "info",
        );
        return;
      }

      // 复制 / 粘贴 / 原地克隆（默认 Ctrl+C / V / D，支持跨图谱 Tab 与子流程内外子图级剪贴板）
      if (matchesShortcut(event, "node.copy") && selIds.length > 0) {
        event.preventDefault();
        clipboardRef.current = [...selIds];
        const layoutNodesNow =
          chamberPathRef.current.length > 0
            ? (ctx.activeLayoutNodes as Record<string, LayoutEntry>)
            : layoutStore.getSnapshot().nodes;
        const payload = serializeSubgraphSelection(selIds, activeTopologyRef.current, layoutNodesNow);
        if (payload) {
          writeSubgraphClipboard(payload);
          const edgeInfo =
            payload.internalEdges.length > 0
              ? pickLocale(
                  localeRef.current,
                  ` 与 ${payload.internalEdges.length} 条内部连线`,
                  ` & ${payload.internalEdges.length} internal edge(s)`,
                )
              : "";
          interactionStore.notify(
            pickLocale(
              localeRef.current,
              `已复制 ${payload.nodes.length} 个节点${edgeInfo}（支持跨页签粘贴）`,
              `Copied ${payload.nodes.length} node(s)${edgeInfo} (cross-tab ready)`,
            ),
            "info",
          );
        }
        return;
      }
      const isDuplicate = matchesShortcut(event, "node.duplicate");
      const isPaste = !isDuplicate && matchesShortcut(event, "node.paste");
      if ((isDuplicate || isPaste) && mode === "studio") {
        const layoutNodesNow =
          chamberPathRef.current.length > 0
            ? (ctx.activeLayoutNodes as Record<string, LayoutEntry>)
            : layoutStore.getSnapshot().nodes;
        const payload = isDuplicate
          ? serializeSubgraphSelection(selIds, activeTopologyRef.current, layoutNodesNow)
          : readSubgraphClipboard() ??
            (clipboardRef.current.length > 0
              ? serializeSubgraphSelection(clipboardRef.current, activeTopologyRef.current, layoutNodesNow)
              : null);
        if (!payload || payload.nodes.length === 0) return;
        event.preventDefault();

        const sameGraphOrigin = payload.nodes.reduce<{ x: number; y: number } | null>((acc, item) => {
          const p = layoutNodesNow[item.origUid];
          if (!p) return acc;
          return acc ? { x: Math.min(acc.x, p.x), y: Math.min(acc.y, p.y) } : { x: p.x, y: p.y };
        }, null);
        const anchorPos =
          payload.sourceGraphId === activeTopologyRef.current.id && sameGraphOrigin
            ? { x: sameGraphOrigin.x + 40, y: sameGraphOrigin.y + 40 }
            : { x: 140, y: 140 };

        if (chamberPathRef.current.length > 0) {
          let createdUids: string[] = [];
          let edgeCount = 0;
          void mutateActiveChamberRef.current?.((chamberCtx) => {
            const pasted = applySubgraphPasteToChamber(
              payload,
              chamberCtx.graph,
              chamberCtx.layout,
              anchorPos,
              newUid,
            );
            createdUids = pasted.createdUids;
            edgeCount = pasted.createdEdgeCount;
            return { graph: pasted.graph, layout: pasted.layout };
          }, `粘贴 ${payload.nodes.length} 个子图节点`).then((ok) => {
            if (!ok || createdUids.length === 0) return;
            interactionStore.setSelectedNodes(createdUids);
            interactionStore.notify(
              pickLocale(
                localeRef.current,
                `已在子流程内粘贴 ${createdUids.length} 个节点${edgeCount > 0 ? `与 ${edgeCount} 条连线` : ""}`,
                `Pasted ${createdUids.length} node(s)${edgeCount > 0 ? ` & ${edgeCount} edge(s)` : ""} inside Subflow`,
              ),
              "success",
            );
          });
          return;
        }

        const plan = planSubgraphPaste(payload, activeTopologyRef.current, anchorPos, prefabs, newUid);
        if (plan.ops.length > 0) {
          void applyOpsRef.current?.(plan.ops, `粘贴 ${plan.createdUids.length} 个子图节点`).then((ok) => {
            if (!ok) return;
            layoutStore.setNodesPositions(plan.positions, { persist: true });
            interactionStore.setSelectedNodes(plan.createdUids);
            interactionStore.notify(
              pickLocale(
                localeRef.current,
                `已粘贴 ${plan.createdUids.length} 个节点${plan.createdEdgeCount > 0 ? `与 ${plan.createdEdgeCount} 条连线` : ""}`,
                `Pasted ${plan.createdUids.length} node(s)${plan.createdEdgeCount > 0 ? ` & ${plan.createdEdgeCount} edge(s)` : ""}`,
              ),
              "success",
            );
          });
        }
        return;
      }

      // Delete / Backspace 删除选中节点或连线（统一经 applyOps，带断线自动回收演化端口与 409 冲突保护）
      if (matchesShortcut(event, "node.delete") && mode === "studio") {
        if (selEdge) {
          event.preventDefault();
          void deleteEdgeRef.current?.(selEdge);
        } else if (selIds.length > 0) {
          const deletable = selIds.filter((uid) => !isChamberBusUid(uid));
          if (deletable.length === 0) return;
          event.preventDefault();
          void deleteNodesRef.current?.(deletable, "键盘删除");
        }
      }
    };

    const onKeyUp = (event: KeyboardEvent): void => {
      if (event.code === "Space") setSpacePanning(false);
    };
    const onBlur = (): void => {
      setSpacePanning(false);
      setMiddlePanning(false);
    };

    // Wave UX-3：有选中节点时切换所选节点旁路态（默认 Ctrl/Cmd+B）；无选中节点时直接放行给全局左栏收放
    const onBypassKeyCapture = (event: KeyboardEvent): void => {
      if (event.isComposing || event.keyCode === 229) return;
      if (!matchesShortcut(event, "node.toggleBypass")) return;
      const target = event.target as HTMLElement | null;
      const activeEl = typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null;
      if (isEditableFocus(target) || isEditableFocus(activeEl)) return;
      const selIds =
        mode === "studio"
          ? interactionStore
              .getSnapshot()
              .selectedNodeUids.filter((uid) => !isChamberBusUid(uid) && Boolean(activeTopologyRef.current.nodes[uid]))
          : [];
      if (selIds.length === 0) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      void toggleBypassSelectedRef.current?.(selIds);
    };

    // P1-A / A-05：Capture 阶段拦截命令面板快捷键（默认 Ctrl/Cmd+K），避免浏览器地址栏抢占
    const onCmdPaletteCapture = (event: KeyboardEvent): void => {
      if (event.isComposing || event.keyCode === 229) return;
      if (matchesShortcut(event, "global.commandPalette")) {
        const target = event.target instanceof Element ? (event.target as HTMLElement) : null;
        const activeEl =
          typeof document !== "undefined" && document.activeElement instanceof Element
            ? (document.activeElement as HTMLElement)
            : null;
        const inPaletteInput = Boolean(
          target?.closest(".cmd-palette-input") || activeEl?.closest(".cmd-palette-input"),
        );
        if (!inPaletteInput && (isEditableFocus(target) || isEditableFocus(activeEl))) return;
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        setWireDropMenu(null);
        setContextMenu(null);
        setCmdPaletteSpawnPos(null);
        setCmdPaletteOpen((prev) => !prev);
      }
    };

    window.addEventListener("keydown", onCmdPaletteCapture, { capture: true });
    window.addEventListener("keydown", onBypassKeyCapture, true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onCmdPaletteCapture, { capture: true });
      window.removeEventListener("keydown", onBypassKeyCapture, true);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, [editingDesignNodeUid, interactionStore, layoutStore, libraryOpen, mode, prefabs, topology.id, topology.nodes, topology.version, transport, zoomIn, zoomOut]);
}
