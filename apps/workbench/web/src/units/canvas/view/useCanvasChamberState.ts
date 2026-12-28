/**
 * U04 Layer 6 · Active chamber traversal, bus pin summaries, sandbox test runs, breadcrumbs & relay group tracking.
 */
import type { FlowCanvasCtx } from "./canvas-ctx-type.ts";
import { getChamberBusPinUsage, CHAMBER_INPUT_BUS_UID, CHAMBER_OUTPUT_BUS_UID, isChamberBusUid } from "../../../lib/port-wiring.ts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getChamberAtPath, isChamberNode } from "../../../lib/port-wiring.ts";
import { listRelayGroups, normalizeRelayGroupKey, computeWiringRuntimeFlow, resolveNodeWiring, type GraphOpPayload } from "../../../lib/wiring-ui.ts";
import { localizePrefab, pickLocale } from "../../../lib/i18n.ts";
import { MODEL_NOT_CONFIGURED_EVENT, isModelNotConfiguredError, modelNotConfiguredDetail } from "../../../components/wave3-ui-logic.ts";
import type { LayoutEntry, PortDef, Prefab } from "../../../types.ts";
import { readSavedChamberInputs } from "../interaction/canvas-selection.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function useCanvasChamberState(ctx: FlowCanvasCtx) {
  const {
    topology,
    prefabs,
    prefabsById,
    server,
    props,
    propsRef,
    layoutState,
    inter,
    displayedRunView,
    chamberPath,
    chamberPathRef,
    setChamberPath,
    chamberTestInputs,
    chamberTestInputsRef,
    setChamberTestInputs,
    setChamberTestAutoFilledPins,
    chamberTestBusy,
    setChamberTestBusy,
    chamberInitKeyRef,
    interactionStore,
    locale,
    localeRef,
    activeTopologyRef,
    setCenter,
    getZoom,
    pinned,
  setChamberTestPopoverOpen,
  topologyRef,
} = ctx;

  const pinnedNodeUids = useMemo(() => {
    const next = new Set<string>(pinned);
    for (const [uid, meta] of Object.entries(server.slotMetaMap ?? {})) {
      const isSlotPinned = Boolean(meta?.pin?.pinned || (meta as { pinned?: boolean } | undefined)?.pinned);
      if (isSlotPinned) next.add(uid);
      else if (meta && meta.pin && meta.pin.pinned === false) next.delete(uid);
    }
    return [...next];
  }, [pinned, server.slotMetaMap]);

  const activeChamberTarget = useMemo(
    () => (chamberPath.length > 0 ? getChamberAtPath(topology, chamberPath, prefabsById) : undefined),
    [topology, chamberPath, prefabsById],
  );
  const inChamber = Boolean(activeChamberTarget && chamberPath.length > 0);
  const activeTopology = activeChamberTarget?.graph ?? topology;
  activeTopologyRef.current = activeTopology;
  const activeLayoutNodes = activeChamberTarget
    ? (activeChamberTarget.layout?.nodes ?? {})
    : layoutState.nodes;

  const chamberPathKey = chamberPath.join("/");
  const chamberWiredInputPins = useMemo<PortDef[]>(() => {
    if (!inChamber) return [];
    const usage = getChamberBusPinUsage(activeTopology).inputPinUsage;
    const inBus = activeTopology.nodes[CHAMBER_INPUT_BUS_UID];
    const pins = inBus?.overrides.ports?.outputs ?? [];
    return pins.filter((pin) => (usage[pin.id] ?? 0) > 0);
  }, [inChamber, activeTopology]);

  const chamberBusPinOutputs = useMemo<Record<string, string>>(() => {
    if (!inChamber || !props.chamberOutputPinSinkUids || !props.chamberSlotMetaMap) return {};
    const out: Record<string, string> = {};
    for (const [pinId, sinkUid] of Object.entries(props.chamberOutputPinSinkUids)) {
      const content = props.chamberSlotMetaMap[sinkUid]?.latestRecord?.output?.content?.trim();
      if (content) out[pinId] = content;
    }
    return out;
  }, [inChamber, props.chamberOutputPinSinkUids, props.chamberSlotMetaMap]);

  const chamberOutputEntries = useMemo<Array<{ pinId: string; pinLabel: string; content: string }>>(() => {
    if (!inChamber) return [];
    const outBus = activeTopology.nodes[CHAMBER_OUTPUT_BUS_UID];
    const pins = outBus?.overrides.ports?.inputs ?? [];
    const seen = new Set<string>();
    const list: Array<{ pinId: string; pinLabel: string; content: string }> = [];
    for (const pin of pins) {
      const content = chamberBusPinOutputs[pin.id];
      if (content) {
        seen.add(pin.id);
        list.push({
          pinId: pin.id,
          pinLabel: `${pickLocale(locale, "子流程出口", "Subflow Out")} · ${pin.label || pin.id}`,
          content,
        });
      }
    }
    for (const [pinId, content] of Object.entries(chamberBusPinOutputs)) {
      if (!seen.has(pinId)) {
        list.push({
          pinId,
          pinLabel: `${pickLocale(locale, "子流程出口", "Subflow Out")} · ${pinId}`,
          content,
        });
      }
    }
    // 同时收录室内各活跃节点（sink / worker / judge / script）的真实产出，保证单跑单节点或未连输出总排时也能一眼验收产物。
    if (props.chamberSlotMetaMap) {
      const innerNodes = Object.values(activeTopology.nodes)
        .filter((n) => n.lifecycle === "active" && !isChamberBusUid(n.uid) && n.primitive !== "source")
        .sort((a, b) => (a.primitive === "sink" ? -1 : b.primitive === "sink" ? 1 : a.uid.localeCompare(b.uid)));
      for (const n of innerNodes) {
        const content = props.chamberSlotMetaMap[n.uid]?.latestRecord?.output?.content?.trim();
        if (!content) continue;
        const prefab = n.prefabId ? prefabs.find((p) => p.id === n.prefabId) : undefined;
        const label = String(n.overrides.label || (prefab ? localizePrefab(prefab, locale).name : undefined) || n.uid);
        const prefix =
          n.primitive === "sink"
            ? pickLocale(locale, "交付", "Delivery")
            : pickLocale(locale, "节点", "Node");
        list.push({ pinId: `node:${n.uid}`, pinLabel: `${prefix} · ${label}`, content });
      }
    }
    return list;
  }, [inChamber, activeTopology, chamberBusPinOutputs, props.chamberSlotMetaMap, prefabs, locale]);

  const getOuterUpstreamHintForPin = useCallback(
    (pinId: string, path: readonly string[]): { text: string; sourceLabel: string } | null => {
      if (path.length !== 1) return null;
      const rootChamberUid = path[0]!;
      const rootChamberNode = topology.nodes[rootChamberUid];
      const firstPinId = rootChamberNode?.overrides.ports?.inputs?.[0]?.id;
      const matchingEdges = Object.values(topology.edges).filter(
        (edge) =>
          edge.enabled &&
          edge.to === rootChamberUid &&
          (edge.toPort === pinId || (!edge.toPort && (pinId === "in" || pinId === firstPinId))),
      );
      for (const edge of matchingEdges) {
        const content = server.slotMetaMap?.[edge.from]?.latestRecord?.output?.content?.trim();
        if (content) {
          const upNode = topology.nodes[edge.from];
          const upPrefab = upNode?.prefabId ? prefabs.find((p) => p.id === upNode.prefabId) : undefined;
          const sourceLabel = String(upNode?.overrides.label || upPrefab?.name || edge.from);
          return { text: content, sourceLabel };
        }
      }
      return null;
    },
    [topology, server.slotMetaMap, prefabs],
  );

  useEffect(() => {
    if (!inChamber) {
      setChamberTestPopoverOpen(false);
      chamberInitKeyRef.current = "";
      return;
    }
    const scopeKey = `${topology.id}:${chamberPathKey}`;
    const switchingScope = chamberInitKeyRef.current !== scopeKey;
    chamberInitKeyRef.current = scopeKey;
    const saved = readSavedChamberInputs(topology.id, chamberPath);
    const nextAuto: Record<string, string> = {};
    setChamberTestInputs((prev) => {
      const next: Record<string, string> = switchingScope ? {} : { ...prev };
      for (const pin of chamberWiredInputPins) {
        if (!switchingScope && Object.prototype.hasOwnProperty.call(prev, pin.id)) {
          continue;
        }
        if (saved && Object.prototype.hasOwnProperty.call(saved, pin.id)) {
          next[pin.id] = saved[pin.id]!;
        } else {
          const hint = getOuterUpstreamHintForPin(pin.id, chamberPath);
          if (hint) {
            next[pin.id] = hint.text;
            nextAuto[pin.id] = hint.sourceLabel;
          } else {
            next[pin.id] = "";
          }
        }
      }
      return next;
    });
    if (switchingScope) {
      setChamberTestAutoFilledPins(nextAuto);
    } else if (Object.keys(nextAuto).length > 0) {
      setChamberTestAutoFilledPins((prev) => ({ ...prev, ...nextAuto }));
    }
  }, [inChamber, topology.id, chamberPathKey, chamberPath, chamberWiredInputPins, getOuterUpstreamHintForPin]);

  const buildSavedChamberInputs = useCallback(
    (path: readonly string[]): Record<string, string> => {
      const pathKey = path.join("/");
      const sameActive = pathKey === chamberPathRef.current.join("/");
      const saved = readSavedChamberInputs(topologyRef.current.id, path);
      const out: Record<string, string> = {};
      for (const pin of chamberWiredInputPins) {
        if (sameActive && Object.prototype.hasOwnProperty.call(chamberTestInputsRef.current, pin.id)) {
          out[pin.id] = chamberTestInputsRef.current[pin.id] ?? "";
        } else if (saved && Object.prototype.hasOwnProperty.call(saved, pin.id)) {
          out[pin.id] = saved[pin.id]!;
        } else {
          out[pin.id] = getOuterUpstreamHintForPin(pin.id, path)?.text ?? "";
        }
      }
      return out;
    },
    [chamberWiredInputPins, getOuterUpstreamHintForPin],
  );

  const startChamberTestRun = useCallback(
    async (opts?: {
      inputs?: Record<string, string>;
      target?: { mode: "full" | "run_single_node"; nodeUid?: string };
    }): Promise<void> => {
      const path = chamberPathRef.current;
      if (path.length === 0 || chamberTestBusy) return;
      const starter = propsRef.current.onStartChamberTestRun;
      if (!starter) {
        interactionStore.notify(
          pickLocale(localeRef.current, "当前页面暂不支持子流程试运行", "Subflow test run is not supported on this page"),
          "warn",
        );
        return;
      }
      setChamberTestBusy(true);
      try {
        const res = await starter({
          chamberPath: path,
          ...(opts?.inputs ? { chamberInputs: opts.inputs } : {}),
          ...(opts?.target ? { target: opts.target } : {}),
        });
        if (res?.runId) {
          interactionStore.notify(
            opts?.target?.mode === "run_single_node"
              ? pickLocale(localeRef.current, "已开始单步试运行，画布将实时显示进度", "Single-step test run started; live progress shown on canvas")
              : pickLocale(localeRef.current, "已开始子流程试运行，画布将实时显示进度", "Subflow test run started; live progress shown on canvas"),
            "success",
          );
        }
      } catch (err) {
        if (isModelNotConfiguredError(err)) {
          window.dispatchEvent(new CustomEvent(MODEL_NOT_CONFIGURED_EVENT, { detail: modelNotConfiguredDetail(err) }));
        } else {
          interactionStore.notify((err as Error).message, "error");
        }
      } finally {
        setChamberTestBusy(false);
      }
    },
    [chamberTestBusy, interactionStore],
  );

  // 若某个下钻路径对应的子流程被删或已不存在，安全回退到最近有效层级。
  useEffect(() => {
    if (chamberPath.length > 0 && !activeChamberTarget) {
      setChamberPath((prev) => prev.slice(0, -1));
    }
  }, [chamberPath, activeChamberTarget]);

  const chamberBreadcrumbs = useMemo(() => {
    const items: Array<{ label: string; depth: number }> = [
      { label: topology.name || pickLocale(locale, "产线", "Pipeline"), depth: 0 },
    ];
    for (let i = 0; i < chamberPath.length; i++) {
      const target = getChamberAtPath(topology, chamberPath.slice(0, i + 1), prefabsById);
      const uid = chamberPath[i]!;
      const prefabName = target?.node.prefabId ? prefabsById[target.node.prefabId]?.name : undefined;
      const label = String(target?.node.overrides.label ?? prefabName ?? uid);
      items.push({ label, depth: i + 1 });
    }
    return items;
  }, [topology, chamberPath, prefabsById, locale]);

  const [hoveredRelayGroupKey, setHoveredRelayGroupKey] = useState<string | null>(null);
  const prefabsMap = useMemo(() => new Map(prefabs.map((p) => [p.id, p])), [prefabs]);
  /** W24-3：把事件流里的内部 nodeUid 解析为用户可读的步骤名，时间轴不再裸露 `n_xxx`。 */
  const resolveCanvasNodeName = useCallback((uid: string): string => {
    const node = activeTopologyRef.current.nodes[uid];
    if (!node) return uid;
    const prefab = node.prefabId ? prefabsMap.get(node.prefabId) : undefined;
    return String(node.overrides.label || (prefab ? localizePrefab(prefab, localeRef.current).name : "") || uid);
  }, [prefabsMap]);
  const relayGroups = useMemo(() => listRelayGroups(activeTopology, prefabsMap), [activeTopology, prefabsMap]);
  const relayGroupByKey = useMemo(() => {
    const map = new Map<string, (typeof relayGroups)[number]>();
    for (const g of relayGroups) {
      map.set(g.groupId, g);
      map.set(`name:${g.groupName}`, g);
    }
    return map;
  }, [relayGroups]);

  const effectiveRunView = inChamber ? (props.chamberRunView ?? null) : displayedRunView;
  const wiringRuntimeFlow = useMemo(() => {
    const bizStates: Record<string, string | undefined> = {};
    if (effectiveRunView?.nodes) {
      for (const nr of effectiveRunView.nodes) {
        if (nr?.nodeUid) bizStates[nr.nodeUid] = nr.status;
      }
    }
    return computeWiringRuntimeFlow(activeTopology, bizStates, prefabsMap);
  }, [activeTopology, effectiveRunView, prefabsMap]);

  /** 当前触发无线配对光弧透视的传线盒组 key（悬停优先，其次当前选中的收/出线盒）。 */
  const activePeekRelayGroupKey = useMemo(() => {
    if (hoveredRelayGroupKey) return hoveredRelayGroupKey;
    if (inter.selectedNodeUids.length === 1) {
      const selNode = activeTopology.nodes[inter.selectedNodeUids[0]!];
      const w = resolveNodeWiring(selNode, prefabsMap);
      if (w && (w.kind === "relay_in" || w.kind === "relay_out")) {
        return normalizeRelayGroupKey(w) || null;
      }
    }
    return null;
  }, [hoveredRelayGroupKey, inter.selectedNodeUids, activeTopology.nodes, prefabsMap]);

  /** 统一执行布线原子操作（主画布走 graph.apply + layoutStore；室节点内部走 mutateActiveChamber）。 */
  const applyWiringOpsRef = useRef<
    (ops: GraphOpPayload[], message: string, layoutPatch?: Record<string, LayoutEntry>) => Promise<boolean>
  >(async () => false);

  const focusNodeCenterByUid = useCallback(
    (targetUid: string): void => {
      const box = activeLayoutNodes[targetUid];
      if (!box) return;
      const cx = box.x + (box.w ?? 192) / 2;
      const cy = box.y + (box.h ?? 104) / 2;
      setCenter(cx, cy, { zoom: Math.max(getZoom(), 0.9), duration: 280 });
      interactionStore.selectNode(targetUid);
    },
    [activeLayoutNodes, setCenter, getZoom, interactionStore],
  );

  return {
    pinnedNodeUids,
    activeChamberTarget,
    inChamber,
    activeTopology,
    activeLayoutNodes,
    chamberPathKey,
    chamberWiredInputPins,
    chamberBusPinOutputs,
    chamberOutputEntries,
    getOuterUpstreamHintForPin,
    buildSavedChamberInputs,
    startChamberTestRun,
    chamberBreadcrumbs,
    hoveredRelayGroupKey,
    setHoveredRelayGroupKey,
    prefabsMap,
    resolveCanvasNodeName,
    relayGroups,
    relayGroupByKey,
    effectiveRunView,
    wiringRuntimeFlow,
    activePeekRelayGroupKey,
    applyWiringOpsRef,
    focusNodeCenterByUid,
  };
}
