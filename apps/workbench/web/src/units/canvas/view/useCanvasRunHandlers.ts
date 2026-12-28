/**
 * U04 Layer 6 · buildFlowGraph memo, node quick-run (with D-06 chamber run-scope parity),
 * pin/reset/collapse/inline-patch/web-fetch/exposed-controls/group/media-url handlers.
 */
import type { FlowCanvasCtx } from "./canvas-ctx-type.ts";
import { localizePrefab } from "../../../lib/i18n.ts";
import { isMethodNotFoundError } from "../../../api/daemon-client.ts";
import { isChamberBusUid } from "../../../lib/port-wiring.ts";
import { FLOW_NODE_WIDTH, FLOW_NODE_HEIGHT } from "../../../lib/flow-graph.ts";
import { hostnameLabelFromUrl } from "../interaction/canvas-dnd.ts";
import { type LayoutGroup } from "../../../store/layout-store.ts";
import { useCallback, useMemo, useRef } from "react";
import { buildFlowGraph } from "../../../lib/flow-graph.ts";
import { hasUnreadyRequiredUpstream } from "../../../lib/canvas-placement-ux.ts";
import { resolveMediaUrl as resolveUnifiedMediaUrl } from "../../../lib/media-url.ts";
import { deepMergeConfigField, resolvePrefabDefaults } from "../../../lib/prefab-diff.ts";
import { pickLocale } from "../../../lib/i18n.ts";
import type { ExposedControlDef, ExposedControlValue } from "../../../components/CalciteFlowNode.tsx";
import { MODEL_NOT_CONFIGURED_EVENT, RUN_STARTED_EVENT, isModelNotConfiguredError, modelNotConfiguredDetail, type RunStartedDetail } from "../../../components/wave3-ui-logic.ts";
import type { NodeConfig, Prefab, WebSourceSnapshot } from "../../../types.ts";
import { resolveChamberSingleRunScope } from "../chamber/chamber-run-scope.ts";
import { GROUP_COLORS, buildExposedControlOverridesPatch, newUid } from "../interaction/canvas-selection.ts";
import { EMPTY_SELECTED_UIDS } from "./canvas-types.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function useCanvasRunHandlers(ctx: FlowCanvasCtx) {
  const {
    activeTopology,
    activeTopologyRef,
    prefabs,
    prefabsById,
    activeLayoutNodes,
    inChamber,
    inter,
    props,
    propsRef,
    displayedRunView,
    server,
    mode,
    pinnedNodeUids,
    pinned,
    setPinned,
    quickRunBusyRef,
    pinBusyRef,
    resetSessionBusyRef,
    chamberPathRef,
    buildSavedChamberInputs,
    topology,
    transport,
    interactionStore,
    layoutStore,
    layoutState,
    localeRef,
    onRefresh,
    mutateActiveChamberRef,
    applyOpsRef,
    mediaTicket,
    mediaRevision,
    setFetchingWebNodeUids,
    topologyRef,
  prefabsByIdRef,
  desktopApp,
} = ctx;

  const built = useMemo(
    () =>
      buildFlowGraph({
        topology: activeTopology,
        prefabs,
        layout: activeLayoutNodes,
        preview: inChamber ? null : inter.copilotPreview,
        runView: inChamber ? (props.chamberRunView ?? null) : displayedRunView,
        slotMetaMap: inChamber ? (props.chamberSlotMetaMap ?? {}) : server.slotMetaMap,
        selectedNodeUids: EMPTY_SELECTED_UIDS,
        selectedEdgeId: inter.selectedEdgeId,
        mode,
        pinnedNodeUids: inChamber ? [] : pinnedNodeUids,
        liveCommanderStates: inChamber ? undefined : server.liveCommanderStates,
      }),
    [
      activeTopology,
      prefabs,
      activeLayoutNodes,
      inChamber,
      inter.copilotPreview,
      props.chamberRunView,
      props.chamberSlotMetaMap,
      displayedRunView,
      server.slotMetaMap,
      inter.selectedEdgeId,
      mode,
      pinnedNodeUids,
      server.liveCommanderStates,
    ],
  );
  const builtNodesRef = useRef(built.nodes);
  builtNodesRef.current = built.nodes;
  const submitQuickRunRef = useRef<((opts?: { instant?: boolean }) => Promise<void>) | null>(null);

  const quickRunNode = useCallback(
    async (uid: string): Promise<void> => {
      if (quickRunBusyRef.current.has(uid)) return;
      quickRunBusyRef.current.add(uid);
      try {
        if (chamberPathRef.current.length > 0) {
          const innerNode = activeTopologyRef.current.nodes[uid];
          if (!innerNode) return;
          const starter = propsRef.current.onStartChamberTestRun;
          if (!starter) {
            interactionStore.notify(
              pickLocale(localeRef.current, "当前页面暂不支持子流程试运行", "Chamber test run is not supported on this page"),
              "warn",
            );
            return;
          }
          const chamberInputs = buildSavedChamberInputs(chamberPathRef.current);
          // D-06：与顶层单跑同源——自动解析室内必达上游闭包，存在未就绪必达上游时升级为 run_to_node。
          const chamberScope = resolveChamberSingleRunScope(
            activeTopologyRef.current,
            uid,
            propsRef.current.chamberSlotMetaMap,
          );
          const chamberTargetMode = chamberScope.mode === "run_to_node" ? "run_to_node" : "run_single_node";
          const res = await starter({
            chamberPath: chamberPathRef.current,
            chamberInputs,
            target: { mode: chamberTargetMode, nodeUid: uid },
          });
          if (res?.runId) {
            interactionStore.notify(
              chamberTargetMode === "run_to_node"
                ? pickLocale(
                    localeRef.current,
                    "前置步骤尚未产出，已连带运行室内上游后继续",
                    "Prerequisite steps have no output yet — running chamber upstream first",
                  )
                : pickLocale(localeRef.current, "已开始单步试运行，画布将实时显示进度", "Single-step test run started; live progress shown on canvas"),
              "success",
            );
          }
          return;
        }
        const node = topology.nodes[uid];
        if (!node) return;
        // W24-2：新图第一次点中间步骤的「单跑」时，必达上游还没有任何留档 → 后端会抛 `missing_upstream_slot`。
        // 这里先做同源判定并自动升级为 `run_to_node` 连带跑通上游，而不是把裸错误码甩给用户。
        const needsUpstream = hasUnreadyRequiredUpstream(uid, topology, server.slotMetaMap);
        const res = await transport.rpc<{ runId?: string }>("run.start", {
          graphId: topology.id,
          branchId: server.activeBranchId ?? "main",
          target: needsUpstream ? { mode: "run_to_node", nodeUid: uid } : { mode: "run_single_node", nodeUid: uid },
        });
        if (res?.runId) {
          window.dispatchEvent(new CustomEvent<RunStartedDetail>(RUN_STARTED_EVENT, { detail: { runId: res.runId } }));
        }
        interactionStore.notify(
          needsUpstream
            ? pickLocale(
                localeRef.current,
                "该步骤的前置步骤还没有产出，已连带运行上游后继续，画布将实时显示进度",
                "Prerequisite steps have no output yet — running them together first; live progress shown on canvas",
              )
            : pickLocale(localeRef.current, "已开始单节点试跑，画布将实时显示流式状态", "Single-node run started; live status shown on canvas"),
          "success",
        );
      } catch (err) {
        if (isModelNotConfiguredError(err)) {
          window.dispatchEvent(new CustomEvent(MODEL_NOT_CONFIGURED_EVENT, { detail: modelNotConfiguredDetail(err) }));
        } else {
          interactionStore.notify((err as Error).message, "error");
        }
      } finally {
        quickRunBusyRef.current.delete(uid);
      }
    },
    [transport, topology, server.activeBranchId, server.slotMetaMap, interactionStore, buildSavedChamberInputs],
  );

  const pinNode = useCallback(
    async (uid: string): Promise<void> => {
      if (pinBusyRef.current.has(uid)) return;
      pinBusyRef.current.add(uid);
      try {
        const meta = server.slotMetaMap?.[uid];
        const currentlyPinned = Boolean(
          meta?.pin?.pinned || (meta as { pinned?: boolean } | undefined)?.pinned,
        );
        if (currentlyPinned) {
          try {
            await transport.rpc("archive.unpin", {
              graphId: topology.id,
              nodeUid: uid,
              ...(server.activeBranchId ? { branchId: server.activeBranchId } : {}),
            });
            setPinned((prev) => {
              const next = new Set(prev);
              next.delete(uid);
              return next;
            });
            await propsRef.current.onRefresh();
            interactionStore.notify(pickLocale(localeRef.current, "已取消锁定", "Unpinned node output"), "info");
          } catch (err) {
            interactionStore.notify((err as Error).message, "error");
          }
          return;
        }
        const entry = meta?.latestEntry;
        if (!entry || !meta?.latestRecord) {
          interactionStore.notify(
            pickLocale(localeRef.current, "这个步骤还没有生成结果，请先运行一次", "This node has no output yet; run it once first"),
            "warn",
          );
          return;
        }
        try {
          await transport.rpc("archive.pin", {
            graphId: topology.id,
            nodeUid: uid,
            sourceEntry: entry,
            payload: { content: meta.latestRecord.output.content },
            note: pickLocale(localeRef.current, "画布快捷锁定", "Canvas quick pin"),
          });
          setPinned((prev) => {
            const next = new Set(prev);
            next.add(uid);
            return next;
          });
          await propsRef.current.onRefresh();
          interactionStore.notify(pickLocale(localeRef.current, "已锁定当前结果", "Pinned current output"), "success");
        } catch (err) {
          interactionStore.notify((err as Error).message, "error");
        }
      } finally {
        pinBusyRef.current.delete(uid);
      }
    },
    [server.slotMetaMap, server.activeBranchId, transport, topology.id, interactionStore],
  );

  const resetNodeSession = useCallback(
    async (uid: string): Promise<void> => {
      if (resetSessionBusyRef.current.has(uid)) return;
      resetSessionBusyRef.current.add(uid);
      try {
        const targetGraphId =
          chamberPathRef.current.length > 0 && propsRef.current.chamberGraphId
            ? propsRef.current.chamberGraphId
            : topologyRef.current.id;
        await transport.rpc<{ ok: boolean; nodeUid: string; branchId: string; clearedFiles: number }>("node.reset_session", {
          graphId: targetGraphId,
          nodeUid: uid,
          ...(server.activeBranchId ? { branchId: server.activeBranchId } : {}),
        });
        const node = activeTopologyRef.current.nodes[uid];
        const prefab = node?.prefabId ? prefabs.find((p) => p.id === node.prefabId) : undefined;
        const label = String(node?.overrides.label || (prefab ? localizePrefab(prefab, localeRef.current).name : undefined) || uid);
        interactionStore.notify(
          pickLocale(
            localeRef.current,
            `已重置「${label}」对话记忆（节点配置与历史产物已保留）`,
            `Reset conversation memory for "${label}" (config & past artifacts kept)`,
          ),
          "success",
        );
      } catch (err) {
        if (isMethodNotFoundError(err)) {
          interactionStore.notify(
            pickLocale(
              localeRef.current,
              "当前后台版本暂不支持重置对话记忆，请更新后重试",
              "Current daemon version does not support resetting conversation memory",
            ),
            "warn",
          );
        } else {
          interactionStore.notify(
            pickLocale(
              localeRef.current,
              `重置对话失败：${(err as Error).message}`,
              `Failed to reset chat: ${(err as Error).message}`,
            ),
            "error",
          );
        }
      } finally {
        resetSessionBusyRef.current.delete(uid);
      }
    },
    [transport, server.activeBranchId, prefabs, interactionStore],
  );

  const toggleCollapseNode = useCallback(
    (uid: string): void => {
      if (isChamberBusUid(uid)) return;
      if (chamberPathRef.current.length > 0) {
        const curCollapsed = activeLayoutNodes[uid]?.collapsed === true;
        void mutateActiveChamberRef.current?.((ctx) => {
          const prevEntry = ctx.layout?.nodes[uid] ?? {
            x: 120,
            y: 140,
            w: FLOW_NODE_WIDTH,
            h: FLOW_NODE_HEIGHT,
          };
          const { collapsed: _prevCollapsed, ...restEntry } = prevEntry;
          const nextEntry = curCollapsed ? restEntry : { ...restEntry, collapsed: true };
          const nextLayout = ctx.layout
            ? { ...ctx.layout, nodes: { ...ctx.layout.nodes, [uid]: nextEntry } }
            : { schemaVersion: 1 as const, graphId: ctx.graph.id, nodes: { [uid]: nextEntry } };
          return { graph: ctx.graph, layout: nextLayout };
        }, curCollapsed ? `展开子流程内 ${uid}` : `折叠子流程内 ${uid}`);
        return;
      }
      const cur = layoutStore.getSnapshot().nodes[uid]?.collapsed === true;
      layoutStore.setNodePresentation(uid, { collapsed: !cur }, { persist: true });
    },
    [activeLayoutNodes, layoutStore],
  );

  const patchNodeConfigInline = useCallback(
    async (uid: string, patch: Partial<NodeConfig>, label?: string): Promise<void> => {
      if (mode !== "studio") return;
      const targetNode = activeTopologyRef.current.nodes[uid];
      if (!targetNode) return;
      const prefab = targetNode.prefabId ? prefabs.find((p) => p.id === targetNode.prefabId) : undefined;
      const mergedPatch: Partial<NodeConfig> = { ...patch };
      if (patch.source) {
        mergedPatch.source = {
          ...(prefab?.defaults?.source ?? {}),
          ...(targetNode.overrides.source ?? {}),
          ...patch.source,
          ...(patch.source.web
            ? {
                web: {
                  ...(prefab?.defaults?.source?.web ?? {}),
                  ...(targetNode.overrides.source?.web ?? {}),
                  ...patch.source.web,
                },
              }
            : {}),
        };
      }
      if (patch.mediaGen) {
        mergedPatch.mediaGen = {
          ...(prefab?.defaults?.mediaGen ?? {}),
          ...(targetNode.overrides.mediaGen ?? {}),
          ...patch.mediaGen,
        };
      }
      if (patch.sink) {
        mergedPatch.sink = {
          ...(prefab?.defaults?.sink ?? {}),
          ...(targetNode.overrides.sink ?? {}),
          ...patch.sink,
        };
      }
      if (chamberPathRef.current.length > 0) {
        await mutateActiveChamberRef.current?.((ctx) => {
          const inner = ctx.graph.nodes[uid];
          if (!inner) return { graph: ctx.graph, layout: ctx.layout };
          return {
            graph: {
              ...ctx.graph,
              nodes: {
                ...ctx.graph.nodes,
                [uid]: { ...inner, overrides: { ...inner.overrides, ...mergedPatch } },
              },
            },
            layout: ctx.layout,
          };
        }, label ?? `内联更新 ${uid}`);
        return;
      }
      await applyOpsRef.current?.(
        [{ op: "patch_node_overrides", uid, patch: mergedPatch }],
        label ?? `内联更新 ${uid}`,
      );
    },
    [mode, prefabs],
  );

  const fetchWebSourceNode = useCallback(
    async (uid: string): Promise<void> => {
      const targetNode = activeTopologyRef.current.nodes[uid];
      if (!targetNode) return;
      const prefab = targetNode.prefabId ? prefabs.find((p) => p.id === targetNode.prefabId) : undefined;
      const webCfg = {
        ...(prefab?.defaults?.source?.web ?? {}),
        ...(targetNode.overrides.source?.web ?? {}),
      };
      const url = String(webCfg.url ?? "").trim();
      if (!url) {
        interactionStore.notify(
          pickLocale(localeRef.current, "请先输入网页 URL 再点击抓取", "Enter a web URL before clicking Fetch"),
          "warn",
        );
        return;
      }
      setFetchingWebNodeUids((prev) => ({ ...prev, [uid]: true }));
      try {
        const res = await transport.rpc<{ snapshot?: WebSourceSnapshot } | WebSourceSnapshot>(
          "web.fetch_preview",
          {
            url,
            ...(webCfg.fetchMode === "fast" || webCfg.fetchMode === "browser"
              ? { fetchMode: webCfg.fetchMode }
              : {}),
            ...(typeof webCfg.waitSelector === "string" && webCfg.waitSelector.trim()
              ? { waitSelector: webCfg.waitSelector.trim() }
              : {}),
            ...(typeof webCfg.maxChars === "number" ? { maxChars: webCfg.maxChars } : {}),
            includeScreenshot: webCfg.includeScreenshot !== false,
          },
        );
        const snapshot =
          res && typeof res === "object" && "snapshot" in res && res.snapshot
            ? res.snapshot
            : (res as WebSourceSnapshot | undefined);
        if (!snapshot || typeof snapshot !== "object" || typeof snapshot.markdown !== "string") {
          interactionStore.notify(
            pickLocale(localeRef.current, "抓取网页返回为空，请检查地址后重试", "Fetched empty web page; check URL and retry"),
            "warn",
          );
          return;
        }
        await patchNodeConfigInline(
          uid,
          {
            source: {
              mode: "web",
              web: {
                url,
                cachedSnapshot: snapshot,
              },
            },
          },
          "抓取网页快照",
        );
        const chars = snapshot.charCount ?? snapshot.markdown.length;
        interactionStore.notify(
          pickLocale(
            localeRef.current,
            `已抓取「${snapshot.title || hostnameLabelFromUrl(url, "zh-CN")}」（${chars.toLocaleString()} 字）`,
            `Fetched "${snapshot.title || hostnameLabelFromUrl(url, "en-US")}" (${chars.toLocaleString()} chars)`,
          ),
          "success",
        );
      } catch (err) {
        interactionStore.notify(
          pickLocale(
            localeRef.current,
            `抓取网页失败：${(err as Error).message}`,
            `Web fetch failed: ${(err as Error).message}`,
          ),
          "error",
        );
      } finally {
        setFetchingWebNodeUids((prev) => {
          const next = { ...prev };
          delete next[uid];
          return next;
        });
      }
    },
    [prefabs, transport, patchNodeConfigInline, interactionStore],
  );

  const handleUpdateExposedControl = useCallback(
    async (uid: string, control: ExposedControlDef, nextValue: ExposedControlValue): Promise<void> => {
      if (mode !== "studio") return;
      const targetNode = activeTopologyRef.current.nodes[uid];
      if (!targetNode) return;
      const patch = buildExposedControlOverridesPatch(
        targetNode,
        control,
        nextValue,
        prefabsByIdRef.current,
      );
      const label = `调值 ${control.label}`;
      if (chamberPathRef.current.length > 0) {
        await mutateActiveChamberRef.current?.((ctx) => {
          const inner = ctx.graph.nodes[uid];
          if (!inner) return { graph: ctx.graph, layout: ctx.layout };
          return {
            graph: {
              ...ctx.graph,
              nodes: {
                ...ctx.graph.nodes,
                [uid]: {
                  ...inner,
                  overrides: { ...inner.overrides, ...(patch as Partial<NodeConfig>) },
                },
              },
            },
            layout: ctx.layout,
          };
        }, label);
        return;
      }
      await applyOpsRef.current?.(
        [{ op: "patch_node_overrides", uid, patch }],
        label,
      );
    },
    [mode],
  );

  const handleToggleParamSocket = useCallback(
    async (uid: string, paramKey: string): Promise<void> => {
      if (mode !== "studio") return;
      const targetNode = activeTopologyRef.current.nodes[uid];
      if (!targetNode) return;
      const prefabDefaults = targetNode.prefabId
        ? prefabsByIdRef.current[targetNode.prefabId]?.defaults
        : undefined;
      const current = Array.isArray(targetNode.overrides.socketizedParams)
        ? targetNode.overrides.socketizedParams
        : Array.isArray(prefabDefaults?.socketizedParams)
          ? prefabDefaults.socketizedParams
          : [];
      const exists = current.includes(paramKey);
      const nextList = exists ? current.filter((k) => k !== paramKey) : [...current, paramKey];
      const patch: Partial<NodeConfig> = { socketizedParams: nextList };
      const label = exists
        ? pickLocale(localeRef.current, `参数「${paramKey}」还原为内联控件`, `Restore "${paramKey}" inline`)
        : pickLocale(localeRef.current, `参数「${paramKey}」转为输入槽位`, `Convert "${paramKey}" to input socket`);
      if (chamberPathRef.current.length > 0) {
        await mutateActiveChamberRef.current?.((ctx) => {
          const inner = ctx.graph.nodes[uid];
          if (!inner) return { graph: ctx.graph, layout: ctx.layout };
          return {
            graph: {
              ...ctx.graph,
              nodes: {
                ...ctx.graph.nodes,
                [uid]: {
                  ...inner,
                  overrides: { ...inner.overrides, ...patch },
                },
              },
            },
            layout: ctx.layout,
          };
        }, label);
        return;
      }
      await applyOpsRef.current?.([{ op: "patch_node_overrides", uid, patch }], label);
      interactionStore.notify(
        exists
          ? pickLocale(localeRef.current, `已将「${paramKey}」恢复为卡面控件`, `Restored "${paramKey}" to card control`)
          : pickLocale(localeRef.current, `已将「${paramKey}」转为输入槽位（轮廓自动弹性扩展）`, `Converted "${paramKey}" to input socket`),
        "info",
      );
    },
    [mode, interactionStore],
  );

  const createGroupFromSelection = useCallback(
    (anchorUid: string): void => {
      if (inChamber || mode !== "studio") return;
      const curSel = interactionStore
        .getSnapshot()
        .selectedNodeUids.filter((id) => !isChamberBusUid(id) && Boolean(activeTopologyRef.current.nodes[id]));
      const targetUids = curSel.includes(anchorUid) && curSel.length > 0 ? curSel : [anchorUid];
      const boxes = built.nodes.filter((n) => targetUids.includes(n.id));
      if (boxes.length === 0) return;
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const box of boxes) {
        minX = Math.min(minX, box.position.x);
        minY = Math.min(minY, box.position.y);
        maxX = Math.max(maxX, box.position.x + box.width);
        maxY = Math.max(maxY, box.position.y + box.height);
      }
      const existingCount = Object.keys(layoutStore.getSnapshot().groups).length;
      const padX = 28;
      const padTop = 48;
      const padBottom = 28;
      const group: LayoutGroup = {
        id: newUid("grp"),
        label: pickLocale(localeRef.current, `阶段 ${existingCount + 1}`, `Stage ${existingCount + 1}`),
        color: GROUP_COLORS[existingCount % GROUP_COLORS.length],
        rect: {
          x: Math.round(minX - padX),
          y: Math.round(minY - padTop),
          w: Math.round(maxX - minX + padX * 2),
          h: Math.round(maxY - minY + padTop + padBottom),
        },
      };
      layoutStore.upsertGroup(group, { persist: true });
      interactionStore.notify(
        pickLocale(
          localeRef.current,
          `已创建阶段分组「${group.label}」（双击标题改名，拖动框体可联动平移）`,
          `Created stage group "${group.label}" (double-click title to rename; drag header to move)`,
        ),
        "success",
      );
    },
    [inChamber, mode, interactionStore, built.nodes, layoutStore],
  );

  const resolveMediaUrl = useCallback(
    (uri: string): string | undefined => {
      const trimmed = String(uri ?? "").trim();
      if (!trimmed) return undefined;
      if (/^(https?:|data:|blob:)/i.test(trimmed)) return trimmed;
      if (transport.mode !== "live") return undefined;
      if (!desktopApp && !mediaTicket) return undefined;
      const ticketParam = desktopApp ? undefined : (mediaTicket ?? undefined);
      const baseUrl = (server.connection.baseUrl || "").replace(/\/+$/, "");
      return (
        resolveUnifiedMediaUrl(trimmed, {
          baseUrl,
          graphId: topology.id,
          ticket: ticketParam,
          cacheKey: `${topology.version}-${mediaRevision}`,
        }) ?? undefined
      );
    },
    [desktopApp, mediaTicket, server.connection.baseUrl, topology.id, topology.version, mediaRevision, transport.mode],
  );


  return {
    built,
    builtNodesRef,
    submitQuickRunRef,
    quickRunNode,
    pinNode,
    resetNodeSession,
    toggleCollapseNode,
    patchNodeConfigInline,
    fetchWebSourceNode,
    handleUpdateExposedControl,
    handleToggleParamSocket,
    createGroupFromSelection,
    resolveMediaUrl,
  };
}
