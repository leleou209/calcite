/**
 * U04 Layer 6 · Inspector trigger, top run control bar, bottom pipeline progress pill & floating dock.
 */
import type { FlowCanvasCtx } from "./canvas-ctx-type.ts";
import { isChamberBusUid } from "../../../lib/port-wiring.ts";
import { SURFACE, LINE, INK, MUTED } from "./canvas-types.ts";
import { localizePrefab } from "../../../lib/i18n.ts";
import { Panel } from "@xyflow/react";
import { pickLocale } from "../../../lib/i18n.ts";
import { TimelineScrubber } from "../../../components/TimelineScrubber.tsx";
import { IconAutoLayout, IconFit, IconPause, IconPlay, IconPlus, IconSliders, IconStop, UiIcon } from "../../../components/icons.tsx";
import { ZoomPercentButton } from "./canvas-nodes-and-edges.tsx";
import { DiffusionStatusHud } from "./DiffusionStatusHud.tsx";
import { MultiSelectActionBar } from "./MultiSelectActionBar.tsx";
import { RunReadinessPill } from "./RunReadinessPill.tsx";
import { CanvasFilterLensBar, type CanvasFilterLens } from "./CanvasFilterLensBar.tsx";
import { buildChainWireOps, computeAlignDistributePositions } from "../../../lib/quick-wire-priorities.ts";
import { newUid } from "../interaction/canvas-selection.ts";
import type { FlowCanvasProps } from "./canvas-types.ts";

export interface CanvasFloatingControlsProps {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ctx: FlowCanvasCtx;
}

export function CanvasFloatingControls({ ctx }: CanvasFloatingControlsProps) {
  const {
    props,
    inter,
    locale,
    mode,
    activeRunId,
    runEvents,
    runStatus,
    runBarMeta,
    runningNodes,
    canPause,
    runBusy,
    runAction,
    server,
    interactionStore,
    setTimeTravelView,
    pipelineProgress,
    focusNodeInViewport,
    libraryOpen,
    setLibraryOpen,
    handleResetZoom,
    fitCanvasView,
    autoLayout,
    wheelMode,
    setWheelMode,
    setCmdPaletteSpawnPos,
    setCmdPaletteOpen,
    submitQuickRun,
    quickRunBusy,
    quickRunOpen,
    setQuickRunOpen,
    editingDesignNodeUid,
  activeTopology,
  propsRef,
  prefabs,
  prefabsById,
  inChamber,
  layoutStore,
  activeLayoutNodes,
  applyOps,
  wrapSelectedIntoChamber,
  toggleBypassSelectedNodes,
  deleteNodesByIds,
  transport,
  resolveCanvasNodeName,
  zoomOut,
  zoomIn,
  spacePanning,
  setSpacePanning,
  confirmDialog,
  filterLens,
  setFilterLens,
  filterLensOpen,
  setFilterLensOpen,
  lensCounts,
} = ctx;
  const selectableMultiUids = inter.selectedNodeUids.filter(
    (uid) => !isChamberBusUid(uid) && Boolean(activeTopology.nodes[uid]),
  );
  const hasDiffusionHud =
    !inChamber &&
    (Object.values(activeTopology.nodes).some(
      (n) => n.lifecycle === "active" && n.overrides.authority?.role === "commander",
    ) ||
      Object.keys(server.liveCommanderStates ?? {}).length > 0);
  return (
    <>
        {!inChamber && (
          <DiffusionStatusHud
            topology={activeTopology}
            liveCommanderStates={server.liveCommanderStates}
            governanceOverlayOn={Boolean(props.governanceOverlay)}
            locale={locale}
            onOpenMissionRoom={props.onOpenMissionRoom}
            onToggleOverlay={props.onToggleGovernanceOverlay}
          />
        )}
        {mode === "studio" && selectableMultiUids.length >= 2 && (
          <MultiSelectActionBar
            selectedUids={selectableMultiUids}
            locale={locale}
            inChamber={inChamber}
            topOffsetPx={hasDiffusionHud ? 54 : 10}
            onAlign={(alignMode) => {
              const positions = computeAlignDistributePositions(selectableMultiUids, activeLayoutNodes, alignMode);
              if (Object.keys(positions).length > 0) {
                layoutStore.setNodesPositions(positions, { persist: true, recordUndo: true });
                interactionStore.notify(pickLocale(locale, "已对齐所选节点", "Aligned selected nodes"), "info");
              }
            }}
            onChainWire={() => {
              const ops = buildChainWireOps(selectableMultiUids, activeTopology, activeLayoutNodes, prefabsById, () => newUid("e"));
              if (ops.length === 0) {
                interactionStore.notify(pickLocale(locale, "所选节点均已连线或缺少兼容端口", "Selected nodes are already wired or lack compatible ports"), "info");
                return;
              }
              void applyOps(ops, pickLocale(locale, `串联 ${ops.length} 条连线`, `Chain-wired ${ops.length} edge(s)`)).then((ok) => {
                if (ok) interactionStore.notify(pickLocale(locale, `已自动串联 ${ops.length} 条连线`, `Chain-wired ${ops.length} edge(s)`), "success");
              });
            }}
            onWrapChamber={() => void wrapSelectedIntoChamber(selectableMultiUids[0]!)}
            onToggleBypass={() => void toggleBypassSelectedNodes(selectableMultiUids)}
            onDelete={() => void deleteNodesByIds(selectableMultiUids, "多选工具栏删除")}
          />
        )}
        {/* 选中节点且右侧栏未展开时，右上角显示轻量不挡画布的属性展开入口 */}
        {!props.inspectorVisible && !editingDesignNodeUid && inter.selectedNodeUid && activeTopology.nodes[inter.selectedNodeUid] && (
          <Panel position="top-right" style={{ margin: "10px 12px 0 0" }}>
            <button
              type="button"
              className="btn small"
              data-testid="canvas-open-inspector-btn"
              title={pickLocale(
                locale,
                "打开右侧节点属性栏（也可双击节点或点悬浮栏属性按钮）",
                "Open node properties panel (or double-click node / click Properties)",
              )}
              onClick={() => {
                const uid = inter.selectedNodeUid!;
                propsRef.current.onOpenInspector?.(uid, isChamberBusUid(uid) ? "io" : undefined);
              }}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                maxWidth: 220,
                background: SURFACE,
                border: `1px solid ${LINE}`,
                borderRadius: 10,
                boxShadow: "var(--node-shadow-hover, 0 8px 20px rgba(58,48,24,.10))",
                color: INK,
                fontWeight: 600,
              }}
            >
              <span aria-hidden="true" style={{ display: "inline-flex" }}><UiIcon name="settings" size={11} /></span>
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {pickLocale(locale, "属性", "Properties")} · {(() => {
                  const selNode = activeTopology.nodes[inter.selectedNodeUid!];
                  const selPrefab = selNode?.prefabId ? prefabs.find((p) => p.id === selNode.prefabId) : undefined;
                  return String(
                    selNode?.overrides.label ||
                      (selPrefab ? localizePrefab(selPrefab, locale).name : undefined) ||
                      inter.selectedNodeUid,
                  );
                })()}
              </span>
            </button>
          </Panel>
        )}

        {/* 运行控制 + 时间轴：顶部停靠，互不遮挡（运行中展示控制条 + 时间轴；运行完成后保留时间轴支持端到端历史回放；室节点内部由室面包屑接管顶部槽位） */}
        {!inChamber &&
          activeRunId &&
          (runStatus === "running" ||
            runStatus === "waiting" ||
            runStatus === "pending" ||
            runStatus === "paused" ||
            runEvents.length > 0) && (() => {
            const isLiveRunBar =
              runStatus === "running" ||
              runStatus === "waiting" ||
              runStatus === "pending" ||
              runStatus === "paused";
            const reserveSideSpace = !props.inspectorVisible && Boolean(inter.selectedNodeUid) && !inChamber;
            const widthStyle = props.inspectorVisible
              ? "min(640px, calc(100% - 416px))"
              : reserveSideSpace
                ? "min(620px, calc(100% - 320px))"
                : "min(700px, calc(100% - 28px))";
            return (
          <Panel
            position="top-center"
            style={{
              width: widthStyle,
              margin: 0,
              ...(props.inspectorVisible ? { transform: "translateX(calc(-50% - 190px))" } : {}),
            }}
          >
            <div style={{ display: "grid", gap: 6 }}>
              {isLiveRunBar && (
              <div
                data-testid="flow-run-bar"
                data-run-status={runStatus}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  flexWrap: "wrap",
                  padding: "6px 10px",
                  background: SURFACE,
                  border: `1px solid ${LINE}`,
                  borderRadius: 12,
                  boxShadow: "var(--node-shadow-hover, 0 10px 24px rgba(58,48,24,.10))",
                  fontSize: 10,
                  color: INK,
                }}
              >
                <span style={{ width: 7, height: 7, borderRadius: 999, background: runBarMeta.dot, boxShadow: `0 0 0 3px ${runBarMeta.ring}` }} />
                <b>{runBarMeta.label}</b>
                <span style={{ color: MUTED }}>
                  {runStatus === "paused"
                    ? pickLocale(locale, "已暂停，可随时继续", "Paused; resume anytime")
                    : runStatus === "waiting"
                      ? pickLocale(locale, "等待审批/回答", "Waiting for approval/input")
                      : runStatus === "pending"
                        ? pickLocale(locale, "正在初始化…", "Initializing…")
                        : pickLocale(locale, `${runningNodes} 个节点执行中`, `${runningNodes} node(s) running`)}
                </span>
                <div style={{ marginLeft: "auto", display: "flex", gap: 5 }}>
                  {runStatus === "running" && (
                    <button
                      type="button"
                      className="btn tiny"
                      data-testid="flow-run-pause-btn"
                      disabled={runBusy || !canPause}
                      onClick={() => void runAction("pause")}
                    >
                      <IconPause size={11} />{" "}
                      {server.pausingState === "pausing"
                        ? pickLocale(locale, "暂停中…", "Pausing…")
                        : pickLocale(locale, "暂停", "Pause")}
                    </button>
                  )}
                  {runStatus === "paused" && (
                    <button
                      type="button"
                      className="btn tiny primary"
                      data-testid="flow-run-resume-btn"
                      disabled={runBusy}
                      onClick={() => void runAction("resume")}
                    >
                      <IconPlay size={11} /> {pickLocale(locale, "继续", "Resume")}
                    </button>
                  )}
                  {runStatus === "pending" && (
                    <button
                      type="button"
                      className="btn tiny"
                      disabled
                      title={pickLocale(locale, "运行准备中，暂不可暂停/继续", "Preparing run; pause/resume unavailable yet")}
                    >
                      <IconPause size={11} /> {pickLocale(locale, "准备中…", "Preparing…")}
                    </button>
                  )}
                  <button type="button" className="btn tiny" data-testid="flow-run-stop-btn" disabled={runBusy} onClick={() => void runAction("cancel")}>
                    {pickLocale(locale, "停止", "Stop")}
                  </button>
                </div>
              </div>
              )}
              {runEvents.length > 0 && (
                <div style={{ background: SURFACE, border: `1px solid ${LINE}`, borderRadius: 12, overflow: "hidden", boxShadow: "var(--node-shadow-hover, 0 10px 24px rgba(58,48,24,.08))" }}>
                  <TimelineScrubber
                    runId={activeRunId}
                    events={runEvents}
                    activeRunView={server.activeRunView}
                    transport={transport}
                    interactionStore={interactionStore}
                    onTimeTravelView={setTimeTravelView}
                    onTimeTravelSeqChange={ctx.props.onTimeTravelSeqChange}
                    onReplayFromStep={ctx.props.onReplayFromStep}
                    resolveNodeName={resolveCanvasNodeName}
                  />
                </div>
              )}
            </div>
          </Panel>
            );
          })()}

        {/* 左下角精简图标化浮动控制坞 + 实时流水线进度胶囊 + 可折叠画布语义滤镜条（纵向堆叠，1200×800 与 1440×900 零横向遮挡） */}
        <Panel position="bottom-left" style={{ margin: 0 }}>
          <div className="wc-bottom-left-stack">
            {pipelineProgress && (
              <div
                data-testid="canvas-pipeline-progress"
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 8,
                  padding: "5px 11px",
                  borderRadius: 999,
                  background:
                    pipelineProgress.focusKind === "waiting"
                      ? "color-mix(in srgb, var(--coral) 14%, var(--surface-1))"
                      : "color-mix(in srgb, var(--yellow) 14%, var(--surface-1))",
                  border: `1px solid ${
                    pipelineProgress.focusKind === "waiting"
                      ? "color-mix(in srgb, var(--coral) 48%, var(--border))"
                      : "color-mix(in srgb, var(--yellow) 48%, var(--border))"
                  }`,
                  boxShadow:
                    pipelineProgress.focusKind === "waiting"
                      ? "0 8px 24px rgba(234, 88, 12, 0.16)"
                      : "0 8px 24px rgba(217, 119, 6, 0.18)",
                  color: INK,
                  fontSize: 11,
                  fontWeight: 600,
                  whiteSpace: "nowrap",
                }}
              >
                <span
                  style={{
                    color:
                      pipelineProgress.focusKind === "waiting"
                        ? "color-mix(in srgb, var(--coral) 38%, var(--text-1))"
                        : "color-mix(in srgb, var(--warn-ink) 38%, var(--text-1))",
                    fontWeight: 700,
                  }}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                    <UiIcon name={pipelineProgress.focusKind === "waiting" ? "pause" : "zap"} size={10} />
                    {pipelineProgress.focusKind === "waiting"
                      ? pickLocale(
                          locale,
                          `等待处理 · ${pipelineProgress.doneCount} / ${pipelineProgress.totalCount} 完成`,
                          `Waiting · ${pipelineProgress.doneCount} / ${pipelineProgress.totalCount} done`,
                        )
                      : pickLocale(
                          locale,
                          `流水线进行中 · ${pipelineProgress.doneCount} / ${pipelineProgress.totalCount} 完成`,
                          `Pipeline running · ${pipelineProgress.doneCount} / ${pipelineProgress.totalCount} done`,
                        )}
                  </span>
                </span>
                {pipelineProgress.focusUid && pipelineProgress.focusLabel && (
                  <>
                    <span style={{ color: MUTED }}>·</span>
                    <button
                      type="button"
                      className="nodrag nopan"
                      data-testid="canvas-pipeline-focus-btn"
                      title={pickLocale(locale, "点击跳转到当前步骤", "Jump to active node")}
                      onClick={() => focusNodeInViewport(pipelineProgress.focusUid!)}
                      style={{
                        border: `1px solid ${
                          pipelineProgress.focusKind === "waiting"
                            ? "color-mix(in srgb, var(--coral) 48%, var(--border))"
                            : "color-mix(in srgb, var(--yellow) 48%, var(--border))"
                        }`,
                        background:
                          pipelineProgress.focusKind === "waiting"
                            ? "color-mix(in srgb, var(--coral) 20%, var(--surface-1))"
                            : "color-mix(in srgb, var(--yellow) 20%, var(--surface-1))",
                        color:
                          pipelineProgress.focusKind === "waiting"
                            ? "color-mix(in srgb, var(--coral) 38%, var(--text-1))"
                            : "color-mix(in srgb, var(--warn-ink) 38%, var(--text-1))",
                        borderRadius: 999,
                        padding: "2px 9px",
                        fontSize: 10.5,
                        fontWeight: 700,
                        cursor: "pointer",
                      }}
                    >
                      {pipelineProgress.focusKind === "waiting"
                        ? pickLocale(locale, "处理：", "Action: ")
                        : pickLocale(locale, "当前：", "Active: ")}
                      {pipelineProgress.focusLabel} <UiIcon name="external-link" size={10} />
                    </button>
                  </>
                )}
              </div>
            )}
            {filterLensOpen && (
              <CanvasFilterLensBar
                activeLens={(filterLens as CanvasFilterLens) ?? "all"}
                counts={lensCounts ?? { all: 0, failed: 0, bypassed: 0, unwired: 0, agent: 0, media: 0 }}
                locale={locale}
                onSelectLens={(next) => setFilterLens?.(next)}
                onClose={() => setFilterLensOpen?.(false)}
              />
            )}
          <div className="canvas-floating-dock" data-testid="canvas-floating-dock">
            <button
              type="button"
              className={`canvas-dock-icon-btn ${libraryOpen ? "active" : ""}`}
              data-testid="studio-add-node-btn"
              title={pickLocale(locale, "添加节点", "Add Node")}
              aria-label={pickLocale(locale, "添加节点", "Add Node")}
              onClick={() => setLibraryOpen((value) => !value)}
            >
              <IconPlus size={14} />
            </button>
            <button
              type="button"
              className="canvas-dock-icon-btn canvas-dock-secondary"
              data-testid="studio-undo-btn"
              title={pickLocale(locale, "撤销画布改动 (Ctrl+Z)", "Undo canvas change (Ctrl+Z)")}
              aria-label={pickLocale(locale, "撤销画布改动", "Undo canvas change")}
              onClick={() => {
                void (async () => {
                  const undoneTopo = await propsRef.current.onUndoTopology?.();
                  if (!undoneTopo) {
                    const undoneLayout = layoutStore.undoLastLayoutBatch();
                    if (undoneLayout) {
                      interactionStore.notify(
                        pickLocale(locale, "已撤销上一步画布布局调整", "Undid last canvas layout change"),
                        "info",
                      );
                    }
                  }
                })();
              }}
            >
              <UiIcon name="undo" size={12} />
            </button>
            <button
              type="button"
              className="canvas-dock-icon-btn canvas-dock-secondary"
              data-testid="studio-redo-btn"
              title={pickLocale(locale, "重做画布改动 (Ctrl+Shift+Z)", "Redo canvas change (Ctrl+Shift+Z)")}
              aria-label={pickLocale(locale, "重做画布改动", "Redo canvas change")}
              onClick={() => {
                void (async () => {
                  const redoneTopo = await propsRef.current.onRedoTopology?.();
                  if (!redoneTopo) {
                    const redoneLayout = layoutStore.redoLastLayoutBatch();
                    if (redoneLayout) {
                      interactionStore.notify(
                        pickLocale(locale, "已重做画布布局调整", "Redid canvas layout change"),
                        "info",
                      );
                    }
                  }
                })();
              }}
            >
              <UiIcon name="redo" size={12} />
            </button>
            <button
              type="button"
              className={`canvas-dock-icon-btn ${filterLensOpen || (filterLens && filterLens !== "all") ? "active" : ""}`}
              data-testid="studio-lens-toggle-btn"
              aria-pressed={Boolean(filterLensOpen)}
              title={pickLocale(locale, "语义滤镜（失败 / 已旁路 / 未连线 / Agent / 媒体）", "Semantic Filter Lens (Failed / Bypassed / Unwired / Agent / Media)")}
              aria-label={pickLocale(locale, "画布语义滤镜", "Canvas Filter Lens")}
              onClick={() => setFilterLensOpen?.((prev: boolean) => !prev)}
            >
              <UiIcon name="filter" size={12} />
            </button>
            <span className="canvas-dock-sep canvas-dock-secondary" aria-hidden="true" />
            <button
              type="button"
              className="canvas-dock-icon-btn canvas-dock-secondary"
              title={pickLocale(locale, "缩小", "Zoom Out")}
              aria-label={pickLocale(locale, "缩小", "Zoom Out")}
              onClick={() => void zoomOut({ duration: 160 })}
            >
              <UiIcon name="minus" size={13} />
            </button>
            <span className="canvas-dock-secondary" style={{ display: "inline-flex" }}>
              <ZoomPercentButton onReset={handleResetZoom} compactDock />
            </span>
            <button
              type="button"
              className="canvas-dock-icon-btn canvas-dock-secondary"
              title={pickLocale(locale, "放大", "Zoom In")}
              aria-label={pickLocale(locale, "放大", "Zoom In")}
              onClick={() => void zoomIn({ duration: 160 })}
            >
              <UiIcon name="plus" size={13} />
            </button>
            <button
              type="button"
              className="canvas-dock-icon-btn canvas-dock-secondary"
              title={pickLocale(locale, "适配视图", "Fit View")}
              aria-label={pickLocale(locale, "适配视图", "Fit View")}
              onClick={() => fitCanvasView({ duration: 260 })}
            >
              <IconFit size={13} />
            </button>
            <button
              type="button"
              className={`canvas-dock-icon-btn ${spacePanning ? "active" : ""}`}
              data-testid="studio-pan-toggle"
              title={pickLocale(
                locale,
                spacePanning
                  ? "当前：抓手平移（点击切回框选；Space+左键/中键始终可临时平移）"
                  : "当前：框选（点击切换为抓手平移；Space+左键/中键始终可临时平移）",
                spacePanning
                  ? "Mode: Pan tool (click to switch to Select; Space+drag always pans)"
                  : "Mode: Select tool (click to switch to Pan; Space+drag always pans)",
              )}
              aria-label={pickLocale(locale, spacePanning ? "抓手平移模式" : "框选模式", spacePanning ? "Pan mode" : "Select mode")}
              aria-pressed={spacePanning}
              onClick={() => setSpacePanning((value) => !value)}
            >
              <UiIcon name={spacePanning ? "hand" : "focus"} size={13} />
            </button>
            <button
              type="button"
              className="canvas-dock-icon-btn canvas-dock-secondary"
              onClick={autoLayout}
              title={pickLocale(locale, "一键排版", "Auto Layout")}
              aria-label={pickLocale(locale, "一键排版", "Auto Layout")}
            >
              <IconAutoLayout size={13} />
            </button>
            {!inChamber && (
              <button
                type="button"
                className="canvas-dock-icon-btn canvas-dock-secondary"
                data-testid="studio-blackboard-btn"
                title={pickLocale(locale, "管理状态黑板 (messages / 共享状态槽)", "Manage Blackboard State Slots (messages / shared state)")}
                aria-label={pickLocale(locale, "状态黑板", "State Schema")}
                onClick={() => window.dispatchEvent(new CustomEvent("calcite:open-blackboard"))}
              >
                <UiIcon name="database" size={13} />
              </button>
            )}
            {props.onSaveSnapshot && (
              <button
                type="button"
                className={`canvas-dock-icon-btn canvas-dock-save-btn ${props.hasDraftChanges ? "has-draft" : ""}`}
                data-testid="topbar-snapshot-btn"
                data-dock-save="true"
                disabled={props.savingSnapshot}
                title={pickLocale(
                  locale,
                  props.hasDraftChanges ? "保存产线版本（有未保存改动）" : "保存产线版本（已是最新，点击可保存新版本）",
                  props.hasDraftChanges ? "Save Pipeline Version (unsaved changes)" : "Save Pipeline Version",
                )}
                aria-label={pickLocale(locale, "保存产线版本", "Save Pipeline Version")}
                onClick={props.onSaveSnapshot}
              >
                <UiIcon name="save" size={13} />
                {props.hasDraftChanges && <i className="canvas-dock-dirty-dot" aria-hidden="true" />}
              </button>
            )}
            <span className="canvas-dock-sep" aria-hidden="true" />
            {!inChamber && (
              <RunReadinessPill
                topology={activeTopology}
                prefabsById={prefabsById}
                models={server.models}
                modelDefaults={server.modelDefaults}
                locale={locale}
                onOpenModelSettings={() => {
                  if (props.onOpenModelSettings) props.onOpenModelSettings();
                  else interactionStore.setSection("settings", "connection");
                }}
                onFocusNode={(uid) => {
                  focusNodeInViewport(uid);
                  propsRef.current.onOpenInspector?.(uid, "config");
                }}
                onOpenBlackboard={() => window.dispatchEvent(new CustomEvent("calcite:open-blackboard"))}
              />
            )}
            {props.activeRunStatus === "paused" ? (
              <>
                <button
                  type="button"
                  className="canvas-dock-run-btn"
                  data-testid="studio-resume-run-btn"
                  disabled={quickRunBusy}
                  title={pickLocale(locale, "继续已暂停的运行", "Resume paused run")}
                  onClick={() => void props.onResumeRun?.()}
                >
                  <IconPlay size={12} /> {pickLocale(locale, "继续", "Resume")}
                </button>
                <button
                  type="button"
                  className="canvas-dock-icon-btn"
                  data-testid="studio-stop-run-btn"
                  title={pickLocale(locale, "停止当前运行", "Stop active run")}
                  aria-label={pickLocale(locale, "停止当前运行", "Stop active run")}
                  onClick={() => {
                    confirmDialog.ask({
                      title: pickLocale(locale, "停止当前运行？", "Stop Active Run?"),
                      message: pickLocale(locale, "停止后正在执行的节点会被中止，已产出的结果与证据会保留。", "Running nodes will be aborted while produced results and evidence are preserved."),
                      confirmLabel: pickLocale(locale, "确认停止", "Stop Run"),
                      cancelLabel: pickLocale(locale, "取消", "Cancel"),
                      tone: "danger",
                      onConfirm: () => props.onStopRun?.(),
                    });
                  }}
                >
                  <IconStop size={12} />
                </button>
              </>
            ) : props.activeRunStatus === "pending" ? (
              <button
                type="button"
                className="canvas-dock-run-btn"
                data-testid="studio-quick-run-btn"
                disabled
                title={pickLocale(locale, "正在准备运行环境…", "Preparing run…")}
              >
                {pickLocale(locale, "准备中…", "Preparing…")}
              </button>
            ) : props.activeRunStatus === "running" || props.activeRunStatus === "waiting" ? (
              <button
                type="button"
                className="canvas-dock-run-btn running"
                data-testid="studio-stop-run-btn"
                title={pickLocale(locale, "停止当前运行", "Stop active run")}
                onClick={() => {
                  confirmDialog.ask({
                    title: pickLocale(locale, "停止当前运行？", "Stop Active Run?"),
                    message: pickLocale(locale, "停止后正在执行的节点会被中止，已产出的结果与证据会保留。", "Running nodes will be aborted while produced results and evidence are preserved."),
                    confirmLabel: pickLocale(locale, "确认停止", "Stop Run"),
                    cancelLabel: pickLocale(locale, "取消", "Cancel"),
                    tone: "danger",
                    onConfirm: () => props.onStopRun?.(),
                  });
                }}
              >
                <IconStop size={11} /> {pickLocale(locale, "停止", "Stop")}
              </button>
            ) : (
              <button
                type="button"
                className="canvas-dock-run-btn"
                data-testid="studio-quick-run-btn"
                disabled={quickRunBusy}
                title={pickLocale(locale, "启动运行（按当前产线默认目标一键启动）", "Start run immediately with active pipeline default goal")}
                onClick={() => void submitQuickRun({ instant: true })}
              >
                {quickRunBusy ? (
                  pickLocale(locale, "启动中…", "Starting…")
                ) : (
                  <>
                    <IconPlay size={12} /> {pickLocale(locale, "运行", "Run")}
                  </>
                )}
              </button>
            )}
            <button
              type="button"
              className={`canvas-dock-icon-btn ${quickRunOpen ? "active" : ""}`}
              data-testid="studio-custom-launch-btn"
              title={pickLocale(locale, "定制运行（指定任务目标或费用上限）", "Custom run (goal & budget cap)")}
              aria-label={pickLocale(locale, "定制运行", "Custom run")}
              onClick={() => setQuickRunOpen((value) => !value)}
            >
              <IconSliders size={13} />
            </button>
          </div>
          </div>
        </Panel>
    </>
  );
}
