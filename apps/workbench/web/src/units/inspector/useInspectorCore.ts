import { useEffect, useMemo, useRef, useState } from "react";
import type { DesktopControlSettings, GateRequest, MountEntry, NodeConfig, NodeInstance, PortDef, SlotEntry, Topology } from "../../types.ts";
import { DaemonError, isMethodNotFoundError } from "../../api/daemon-client.ts";
import { useInteraction } from "../../store/hooks.ts";
import { CALCITE_MOUNTS_CHANGED_EVENT } from "../../lib/desktop-bridge.ts";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import type { ExposedControlType } from "../../components/CalciteFlowNode.tsx";
import { useConfirmDialog } from "../../components/ConfirmAction.tsx";
import { defaultPortsForNode, categoryForNode } from "../../lib/flow-graph.ts";
import { isChamberBusUid, isChamberNode, syncChamberPorts, updateChamberAtPath } from "../../lib/port-wiring.ts";
import { getNodeKindSpec } from "../../lib/node-kind-registry.ts";
import { canonicalDeepEqual, computeConfigSaveOps, computeFieldInheritance, deepMergeConfigField, resolvePrefabDefaults } from "../../lib/prefab-diff.ts";
import { commanderChainIssues } from "../../lib/authority-registry.ts";
import { type InspectorProps, BASE_CONFIG, primitiveFallback } from "./inspector-helpers.tsx";

export function useInspectorCore(props: InspectorProps) {
  const [locale] = useLocale();
  const inter = useInteraction(props.interactionStore);
  const { selectedNode, topology, server, transport } = props;
  const [entries, setEntries] = useState<SlotEntry[]>([]);
  const [entryIndex, setEntryIndex] = useState(0);
  const [draft, setDraft] = useState<Partial<NodeConfig>>({});
  const draftRef = useRef<Partial<NodeConfig>>(draft);
  draftRef.current = draft;
  const topologyRef = useRef<Topology>(topology);
  topologyRef.current = topology;
  const rootTopologyRef = useRef<Topology>(props.rootTopology ?? topology);
  rootTopologyRef.current = props.rootTopology ?? topology;
  const chamberPathRef = useRef<string[]>(props.chamberPath ?? []);
  chamberPathRef.current = props.chamberPath ?? [];
  const onTopologyAppliedRef = useRef(props.onTopologyApplied);
  onTopologyAppliedRef.current = props.onTopologyApplied;
  const [boardDraft, setBoardDraft] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [gatePayload, setGatePayload] = useState("");
  const [gateReason, setGateReason] = useState("");
  const [gateBusy, setGateBusy] = useState(false);
  const confirmDialog = useConfirmDialog();
  const [applyFields, setApplyFields] = useState<Set<string>>(new Set());
  /** 逗号/换行列表输入框的原始草稿文本：输入中保留空格与换行，失焦时再归整为数组。 */
  const [rawListFields, setRawListFields] = useState<Record<string, string>>({});
  // ── W7：素材附件 / 外部挂载授权 ──────────────────────────────────
  const [mounts, setMounts] = useState<MountEntry[]>([]);
  const [mcpCatalog, setMcpCatalog] = useState<Array<{ id: string; name: string; enabled: boolean; cachedTools?: Array<{ name: string; description?: string; effectiveAiPrompt?: string }> }>>([]);
  const [cliCatalog, setCliCatalog] = useState<Array<{ id: string; name: string; category?: string; command: string; enabled: boolean; commands?: Array<{ name: string; description?: string; effectiveAiPrompt?: string }> }>>([]);
  const [builtinToolMeta, setBuiltinToolMeta] = useState<Record<string, { name: string; effectiveAiPrompt?: string }>>({});
  const [globalDesktopSettings, setGlobalDesktopSettings] = useState<DesktopControlSettings | null>(null);

  useEffect(() => {
    let alive = true;
    const refreshMcp = (): void => {
      void props.transport
        .rpc<{
          mcpServers?: Array<{ id: string; name: string; enabled: boolean; cachedTools?: Array<{ name: string; description?: string; effectiveAiPrompt?: string }> }>;
          cliToolKits?: Array<{ id: string; name: string; category?: string; command: string; enabled: boolean; commands?: Array<{ name: string; description?: string; effectiveAiPrompt?: string }> }>;
          builtinTools?: Array<{ id: string; name: string; effectiveAiPrompt?: string; aiPrompt?: string }>;
          desktopControl?: DesktopControlSettings;
        }>("tools.list", {})
        .then((res) => {
          if (!alive || !res) return;
          if (Array.isArray(res.mcpServers)) setMcpCatalog(res.mcpServers);
          if (Array.isArray(res.cliToolKits)) setCliCatalog(res.cliToolKits);
          if (Array.isArray(res.builtinTools)) {
            const nextMap: Record<string, { name: string; effectiveAiPrompt?: string }> = {};
            for (const item of res.builtinTools) {
              nextMap[item.id] = {
                name: item.name,
                effectiveAiPrompt: item.effectiveAiPrompt ?? item.aiPrompt,
              };
            }
            setBuiltinToolMeta(nextMap);
          }
          if (res.desktopControl) setGlobalDesktopSettings(res.desktopControl);
        })
        .catch(() => { /* 旧 Demo 模式忽略 */ });
    };
    refreshMcp();
    const onMcpChanged = (): void => { refreshMcp(); };
    if (typeof window !== "undefined") {
      window.addEventListener("calcite:mcp-changed", onMcpChanged);
    }
    return () => {
      alive = false;
      if (typeof window !== "undefined") {
        window.removeEventListener("calcite:mcp-changed", onMcpChanged);
      }
    };
  }, [props.transport]);
  const [attachmentUriDraft, setAttachmentUriDraft] = useState("");
  const [previewAttachmentId, setPreviewAttachmentId] = useState<string | null>(null);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [knNewTitle, setKnNewTitle] = useState("");
  const [knNewContent, setKnNewContent] = useState("");
  const [knNewAvoidRule, setKnNewAvoidRule] = useState("");
  // ── 调值菜单（实例级快速添加控件与滑块本地预览） ──
  const [addControlOpen, setAddControlOpen] = useState(false);
  const [newCtrlLabel, setNewCtrlLabel] = useState("");
  const [newCtrlType, setNewCtrlType] = useState<ExposedControlType>("slider");
  const [newCtrlBindPath, setNewCtrlBindPath] = useState("");
  const [newCtrlOptions, setNewCtrlOptions] = useState("Option A, Option B");
  const [newCtrlShowOnCard, setNewCtrlShowOnCard] = useState(true);
  const [sliderLiveValues, setSliderLiveValues] = useState<Record<string, number>>({});
  const [numberDraftText, setNumberDraftText] = useState<Record<string, string>>({});
  // ── 失焦确定保存 + IME 组合态隔离 + 串行保存锁（彻底消除打字闪回与拼音预输入误存） ──
  const [saveState, setSaveState] = useState<"idle" | "dirty" | "saving" | "saved" | "error">("idle");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [customToolsOpen, setCustomToolsOpen] = useState(false);
  const [toolOverridesOpen, setToolOverridesOpen] = useState(false);
  const [webFetchBusy, setWebFetchBusy] = useState(false);
  const [webFetchError, setWebFetchError] = useState<string | null>(null);
  const [aiDraft, setAiDraft] = useState<{ field: "persona" | "acceptance"; before: string; after: string; rationale?: string } | null>(null);
  const [aiBusy, setAiBusy] = useState(false);
  const [resettingSession, setResettingSession] = useState(false);
  const [sinkRerunBusy, setSinkRerunBusy] = useState(false);
  const pendingRef = useRef<{ uid: string; node: NodeInstance; inherited: Partial<NodeConfig>; draft: Partial<NodeConfig>; chamberPath: string[] } | null>(null);
  const isComposingRef = useRef(false);
  const editingFocusRef = useRef(false);
  const saveInFlightRef = useRef(false);
  const flushRef = useRef<() => void>(() => undefined);
  const lastUidRef = useRef<string | null>(null);

  useEffect(() => {
    setAttachmentUriDraft("");
    setPreviewAttachmentId(null);
    setAttachmentError(null);
    setKnNewTitle("");
    setKnNewContent("");
    setKnNewAvoidRule("");
    setAddControlOpen(false);
    setNewCtrlLabel("");
    setNewCtrlBindPath("");
    setSliderLiveValues({});
    setNumberDraftText({});
    setRawListFields({});
    setToolOverridesOpen(false);
    setWebFetchError(null);
  }, [selectedNode?.uid]);

  // W7：worker / judge 的外部资源挂载授权需要读取当前工作区已挂载目录（旧 Daemon 缺失时静默降级）。
  useEffect(() => {
    if (!selectedNode || !getNodeKindSpec(selectedNode.primitive).showMountGrants) {
      setMounts([]);
      return;
    }
    let live = true;
    const load = (): void => {
      transport
        .rpc<{ mounts?: MountEntry[] }>("mounts.list", {})
        .then((res) => {
          if (live) setMounts(Array.isArray(res?.mounts) ? res.mounts.filter((mount) => mount.enabled) : []);
        })
        .catch(() => {
          if (live) setMounts([]);
        });
    };
    load();
    const onMountsChanged = (): void => load();
    window.addEventListener(CALCITE_MOUNTS_CHANGED_EVENT, onMountsChanged);
    return () => {
      live = false;
      window.removeEventListener(CALCITE_MOUNTS_CHANGED_EVENT, onMountsChanged);
    };
  }, [selectedNode?.uid, selectedNode?.primitive, transport]);

  const prefabsById = useMemo(
    () => Object.fromEntries(props.prefabs.map((prefab) => [prefab.id, prefab])),
    [props.prefabs],
  );
  const prefab = useMemo(
    () => (selectedNode?.prefabId ? prefabsById[selectedNode.prefabId] : undefined),
    [selectedNode?.prefabId, prefabsById],
  );
  const inherited = useMemo(() => {
    if (!selectedNode) return BASE_CONFIG as Partial<NodeConfig>;
    const fallback = primitiveFallback(selectedNode.primitive);
    const { defaults } = resolvePrefabDefaults(selectedNode.prefabId, prefabsById);
    return deepMergeConfigField(fallback, defaults) as Partial<NodeConfig>;
  }, [selectedNode, prefabsById]);
  const effective = useMemo(
    () => (selectedNode ? (deepMergeConfigField(inherited, selectedNode.overrides) as Partial<NodeConfig>) : inherited),
    [selectedNode, inherited],
  );
  const inheritance = useMemo(
    () => (selectedNode ? computeFieldInheritance(selectedNode, prefabsById) : {}),
    [selectedNode, prefabsById],
  );
  const authorityPrefabsById = useMemo(
    () => new Map(props.prefabs.map((item) => [item.id, item])),
    [props.prefabs],
  );
  const commanderIssues = useMemo(() => {
    if (effective.authority?.role !== "commander" || !selectedNode) return [];
    return commanderChainIssues(props.topology, authorityPrefabsById).filter(
      (issue) => issue.uid === selectedNode.uid,
    );
  }, [effective.authority?.role, props.topology, authorityPrefabsById, selectedNode]);

  // 切节点前立即 flush 待保存草稿，彻底消除「切节点静默丢草稿」。
  useEffect(() => {
    const uid = selectedNode?.uid ?? null;
    if (lastUidRef.current && lastUidRef.current !== uid) {
      editingFocusRef.current = false;
      isComposingRef.current = false;
      flushRef.current();
    }
    lastUidRef.current = uid;
    if (!selectedNode) return;
    if (pendingRef.current?.uid === uid) return;
    const nextDraft = structuredClone(effective) as Partial<NodeConfig>;
    draftRef.current = nextDraft;
    setDraft(nextDraft);
    setRawListFields({});
    setApplyFields(new Set(Object.keys(selectedNode.overrides)));
    setEntryIndex(0);
    setAiDraft(null);
    setSaveState("idle");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedNode?.uid]);

  // 外部版本刷新（保存回包 / AI 应用）时同步最新服务端值；正在输入、中文拼写或保存未落定期间绝不覆盖本地文本。
  useEffect(() => {
    if (!selectedNode) return;
    if (editingFocusRef.current || isComposingRef.current || saveInFlightRef.current) return;
    if (pendingRef.current?.uid === selectedNode.uid) return;
    const nextDraft = structuredClone(effective) as Partial<NodeConfig>;
    draftRef.current = nextDraft;
    setDraft(nextDraft);
    setApplyFields(new Set(Object.keys(selectedNode.overrides)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [topology.version, effective]);

  useEffect(() => {
    const inChamber = (props.chamberPath?.length ?? 0) > 0;
    const targetGraphId = inChamber ? (props.chamberGraphId ?? null) : rootTopologyRef.current.id;
    if (
      !selectedNode ||
      isChamberBusUid(selectedNode.uid) ||
      selectedNode.lifecycle !== "active" ||
      !targetGraphId
    ) {
      setEntries([]);
      setEntryIndex(0);
      return;
    }
    let live = true;
    transport.rpc<SlotEntry[]>("archive.list_entries", {
      graphId: targetGraphId,
      nodeUid: selectedNode.uid,
      branchId: server.activeBranchId,
    })
      .then((list) => {
        if (!live) return;
        setEntries(list ?? []);
        setEntryIndex(Math.max(0, (list?.length ?? 1) - 1));
      })
      .catch(() => { if (live) setEntries([]); });
    return () => { live = false; };
  }, [
    selectedNode?.uid,
    selectedNode?.lifecycle,
    topology.id,
    topology.version,
    server.activeBranchId,
    transport,
    props.chamberPath,
    props.chamberGraphId,
    props.displayedRunView?.runId,
    props.displayedRunView?.asOfSeq,
  ]);

  useEffect(() => {
    const next: Record<string, string> = {};
    for (const [key, entry] of Object.entries(server.blackboard)) {
      next[key] = typeof entry.value === "string" ? entry.value : JSON.stringify(entry.value, null, 2);
    }
    setBoardDraft(next);
  }, [server.blackboard]);

  // W2-5：时间旅行时自动定位到 displayedRunView 中该节点的 latestEntry。
  useEffect(() => {
    if (!selectedNode || props.timeTravelSeq === null || props.timeTravelSeq === undefined) return;
    const viewNode = props.displayedRunView?.nodes.find((node) => node.nodeUid === selectedNode.uid);
    const target = viewNode?.latestEntry;
    if (target === undefined) return;
    const index = entries.findIndex((entry) => entry.entry === target);
    if (index >= 0) setEntryIndex(index);
  }, [props.timeTravelSeq, props.displayedRunView, entries, selectedNode]);

  const waitingGate: GateRequest | undefined = selectedNode
    ? server.pendingGates.find((gate) => gate.nodeUid === selectedNode.uid)
    : undefined;
  useEffect(() => { setGatePayload(waitingGate?.currentPayload ?? ""); setGateReason(""); }, [waitingGate?.id]);

  const stale = selectedNode ? server.staleness[selectedNode.uid] : undefined;
  const meta = selectedNode ? server.slotMetaMap[selectedNode.uid] : undefined;
  const currentEntry = entries[entryIndex] ?? entries[entries.length - 1];
  const viewNode = selectedNode
    ? props.displayedRunView?.nodes.find((node) => node.nodeUid === selectedNode.uid)
    : undefined;
  const rawNodeError = currentEntry?.output?.error ?? viewNode?.error;
  const nodeError = typeof rawNodeError === "string" && rawNodeError.trim().length > 0 ? rawNodeError.trim() : null;
  const timeTravelTarget = props.timeTravelSeq !== null && props.timeTravelSeq !== undefined
    ? viewNode?.latestEntry
    : undefined;

  /** 将针对单节点的 patch / unsetFields / execMode / rebind 编码为根图 ops（自动适配主图与任意嵌套室节点）。 */
  const buildRootOpsForNodeMutation = (
    uid: string,
    node: NodeInstance,
    mutation: {
      patch?: Partial<NodeConfig>;
      unsetFields?: string[];
      execMode?: NodeInstance["execMode"];
      rebind?: { prefabId?: string; clearMatchingOverrides?: boolean };
    },
    path: string[],
  ): Array<Record<string, unknown>> => {
    if (path.length > 0) {
      const rootChamberUid = path[0]!;
      const nextRoot = updateChamberAtPath(
        rootTopologyRef.current,
        path,
        (ctx) => {
          const target = ctx.graph.nodes[uid];
          if (!target) return { graph: ctx.graph, layout: ctx.layout };

          let patched: NodeInstance = structuredClone(target);
          if (mutation.rebind) {
            const targetPrefabId = mutation.rebind.prefabId?.trim();
            if (!targetPrefabId) {
              const baseDefaults = resolvePrefabDefaults(target.prefabId, prefabsById).defaults;
              const flattened = deepMergeConfigField(
                deepMergeConfigField(primitiveFallback(target.primitive), baseDefaults),
                target.overrides,
              ) as Partial<NodeConfig>;
              patched.overrides = flattened;
              delete patched.prefabId;
              delete patched.syncedPrefabVersion;
            } else {
              const targetPrefab = prefabsById[targetPrefabId];
              if (targetPrefab && targetPrefab.assetKind !== "pack" && targetPrefab.primitive === target.primitive) {
                if (mutation.rebind.clearMatchingOverrides !== false) {
                  const targetDefaults = deepMergeConfigField(
                    primitiveFallback(targetPrefab.primitive),
                    resolvePrefabDefaults(targetPrefab.id, prefabsById).defaults,
                  ) as Record<string, unknown>;
                  const cleaned: Record<string, unknown> = {};
                  for (const [key, value] of Object.entries(patched.overrides)) {
                    if (!canonicalDeepEqual(value, targetDefaults[key])) {
                      cleaned[key] = value;
                    }
                  }
                  patched.overrides = cleaned as Partial<NodeConfig>;
                }
                patched.prefabId = targetPrefab.id;
                patched.syncedPrefabVersion = targetPrefab.version;
              }
            }
          } else {
            const nextOverrides: Record<string, unknown> = structuredClone(target.overrides) as Record<string, unknown>;
            if (mutation.patch) {
              for (const [key, value] of Object.entries(mutation.patch)) {
                if (value === undefined) delete nextOverrides[key];
                else nextOverrides[key] = structuredClone(value);
              }
            }
            for (const field of mutation.unsetFields ?? []) {
              delete nextOverrides[field];
            }
            patched = {
              ...target,
              ...(mutation.execMode ? { execMode: mutation.execMode } : {}),
              overrides: nextOverrides as Partial<NodeConfig>,
            };
          }

          const patchedInherited = patched.prefabId
            ? resolvePrefabDefaults(patched.prefabId, prefabsById).defaults
            : undefined;
          const patchedConfig = patchedInherited
            ? ({ ...patchedInherited, ...patched.overrides } as Partial<NodeConfig>)
            : undefined;
          if (isChamberNode(patched, patchedConfig) && mutation.patch && "ports" in mutation.patch) {
            patched = syncChamberPorts(patched, "outer_to_inner", prefabsById);
          }
          return {
            graph: { ...ctx.graph, nodes: { ...ctx.graph.nodes, [uid]: patched } },
            layout: ctx.layout,
          };
        },
        prefabsById,
      );
      const updatedChamber = nextRoot.nodes[rootChamberUid];
      if (!updatedChamber) return [];
      return [
        {
          op: "patch_node_overrides",
          uid: rootChamberUid,
          patch: {
            subgraph: updatedChamber.overrides.subgraph,
            ...(updatedChamber.overrides.ports ? { ports: updatedChamber.overrides.ports } : {}),
          },
        },
      ];
    }

    const ops: Array<Record<string, unknown>> = [];
    if (mutation.execMode) {
      ops.push({ op: "set_node_exec_mode", uid, execMode: mutation.execMode });
    }
    const patch = mutation.patch ? ({ ...mutation.patch } as Record<string, unknown>) : {};
    const unsetFields = mutation.unsetFields ?? [];
    if (Object.keys(patch).length > 0 || unsetFields.length > 0) {
      if (isChamberNode(node, effective) && "ports" in patch) {
        const synced = syncChamberPorts(
          { ...node, overrides: { ...node.overrides, ports: patch.ports as NodeConfig["ports"] } },
          "outer_to_inner",
          prefabsById,
        );
        if (synced.overrides.subgraph) patch.subgraph = synced.overrides.subgraph;
      }
      ops.push({
        op: "patch_node_overrides",
        uid,
        patch,
        ...(unsetFields.length > 0 ? { unsetFields } : {}),
      });
    }
    return ops;
  };

  const apply = async (ops: Array<Record<string, unknown>>, okMessage?: string, options: { silent?: boolean } = {}): Promise<boolean> => {
    if (!selectedNode) return false;
    const latestRoot = rootTopologyRef.current;
    const previousVersion = latestRoot.version;
    const path = chamberPathRef.current;
    let finalOps = ops;
    if (path.length > 0) {
      const converted: Array<Record<string, unknown>> = [];
      for (const op of ops) {
        if (op.op === "patch_node_overrides") {
          converted.push(
            ...buildRootOpsForNodeMutation(
              String(op.uid ?? selectedNode.uid),
              selectedNode,
              {
                patch: (op.patch as Partial<NodeConfig> | undefined) ?? {},
                unsetFields: (op.unsetFields as string[] | undefined) ?? [],
              },
              path,
            ),
          );
        } else if (op.op === "set_node_exec_mode") {
          converted.push(
            ...buildRootOpsForNodeMutation(
              String(op.uid ?? selectedNode.uid),
              selectedNode,
              { execMode: op.execMode as NodeInstance["execMode"] },
              path,
            ),
          );
        } else if (op.op === "rebind_node_prefab") {
          converted.push(
            ...buildRootOpsForNodeMutation(
              String(op.uid ?? selectedNode.uid),
              selectedNode,
              {
                rebind: {
                  prefabId: typeof op.prefabId === "string" ? op.prefabId : undefined,
                  clearMatchingOverrides:
                    typeof op.clearMatchingOverrides === "boolean" ? op.clearMatchingOverrides : undefined,
                },
              },
              path,
            ),
          );
        }
      }
      finalOps = converted;
    }
    if (finalOps.length === 0) return false;
    setBusy(true);
    try {
      const res = await transport.rpc<{ ok: boolean; version?: number; message?: string; graph?: Topology; hash?: string }>("graph.apply", {
        graphId: latestRoot.id,
        baseVersion: previousVersion,
        idempotencyKey: `insp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        commitMode: "draft",
        ops: finalOps,
      });
      if (!res.ok) {
        props.interactionStore.notify(res.message ?? pickLocale(locale, "修改被拒绝", "Change rejected"), "error");
        return false;
      }
      props.interactionStore.pushUndoVersion(previousVersion);
      props.onDraftDirty?.();
      if (res.graph) {
        rootTopologyRef.current = res.graph;
        if (onTopologyAppliedRef.current) {
          onTopologyAppliedRef.current(res.graph, { hash: res.hash, draft: true });
        } else {
          await (props.onRefreshLight ?? props.onRefresh)();
        }
      } else {
        await (props.onRefreshLight ?? props.onRefresh)();
      }
      if (okMessage && !options.silent) props.interactionStore.notify(okMessage, "success");
      return true;
    } catch (err) {
      if (err instanceof DaemonError && err.isConflict) {
        props.interactionStore.openConflict({
          method: "graph.apply",
          baseVersion: previousVersion,
          currentVersion: Number(err.data?.currentVersion ?? previousVersion + 1),
          failedOps: finalOps,
          message: err.message,
        });
      } else {
        props.interactionStore.notify((err as Error).message, "error");
      }
      return false;
    } finally {
      setBusy(false);
    }
  };

  /** 失焦 / 切节点 / 离散操作确定落盘（串行互斥 + commitMode: "draft"，绝不在打字或中文 IME 拼写期间触发）。 */
  const flushPending = async (): Promise<void> => {
    if (saveInFlightRef.current) return;
    const pending = pendingRef.current;
    if (!pending) return;
    pendingRef.current = null;
    const { patch, unsetFields } = computeConfigSaveOps(pending.draft, pending.node, pending.inherited);
    if (Object.keys(patch).length === 0 && unsetFields.length === 0) {
      setSaveState("saved");
      return;
    }
    const latestRoot = rootTopologyRef.current;
    const baseVersion = latestRoot.version;
    const ops = buildRootOpsForNodeMutation(
      pending.uid,
      pending.node,
      { patch, unsetFields },
      pending.chamberPath,
    );
    if (ops.length === 0) {
      setSaveState("saved");
      return;
    }
    saveInFlightRef.current = true;
    setSaveState("saving");
    try {
      const res = await transport.rpc<{ ok: boolean; version?: number; message?: string; graph?: Topology; hash?: string }>("graph.apply", {
        graphId: latestRoot.id,
        baseVersion,
        idempotencyKey: `insp-draft-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        commitMode: "draft",
        ops,
      });
      if (!res.ok) {
        setSaveState("error");
        props.interactionStore.notify(res.message ?? pickLocale(locale, "保存被拒绝", "Save rejected"), "error");
        return;
      }
      props.interactionStore.pushUndoVersion(baseVersion);
      props.onDraftDirty?.();
      if (res.graph) {
        rootTopologyRef.current = res.graph;
        if (onTopologyAppliedRef.current) {
          onTopologyAppliedRef.current(res.graph, { hash: res.hash, draft: true });
        } else {
          await (props.onRefreshLight ?? props.onRefresh)();
        }
      } else {
        await (props.onRefreshLight ?? props.onRefresh)();
      }
      if (!pendingRef.current) {
        setSaveState("saved");
      }
    } catch (err) {
      setSaveState("error");
      if (err instanceof DaemonError && err.isConflict) {
        props.interactionStore.openConflict({
          method: "graph.apply",
          baseVersion,
          currentVersion: Number(err.data?.currentVersion ?? baseVersion + 1),
          failedOps: ops,
          message: err.message,
        });
      } else {
        props.interactionStore.notify(pickLocale(locale, `保存失败：${(err as Error).message}`, `Save failed: ${(err as Error).message}`), "error");
      }
    } finally {
      saveInFlightRef.current = false;
      // 若本次保存期间又有新提交请求（且当前不在文本聚焦/IME 拼写中），顺序补发一次。
      if (pendingRef.current && !editingFocusRef.current && !isComposingRef.current) {
        void flushPending();
      }
    }
  };
  const flushPendingDraft = (): Promise<void> => flushPending();
  flushRef.current = () => {
    void flushPendingDraft();
  };

  /** 暂存草稿（文本输入只改本地态，不触发保存；离散控件可传 immediate: true 立即落盘）。 */
  const stageSave = (nextDraft: Partial<NodeConfig>, immediate = false): void => {
    if (!selectedNode) return;
    pendingRef.current = {
      uid: selectedNode.uid,
      node: selectedNode,
      inherited,
      draft: nextDraft,
      chamberPath: [...chamberPathRef.current],
    };
    if (immediate && !isComposingRef.current && !editingFocusRef.current) {
      void flushPending();
    } else {
      setSaveState("dirty");
    }
  };

  useEffect(() => {
    return () => {
      // 卸载时尽力以草稿模式落盘（使用 rootTopologyRef 读取最新 graphId/version，绝不涨版本号）。
      const pending = pendingRef.current;
      if (!pending) return;
      pendingRef.current = null;
      const { patch, unsetFields } = computeConfigSaveOps(pending.draft, pending.node, pending.inherited);
      if (Object.keys(patch).length === 0 && unsetFields.length === 0) return;
      const latestRoot = rootTopologyRef.current;
      const ops = buildRootOpsForNodeMutation(
        pending.uid,
        pending.node,
        { patch, unsetFields },
        pending.chamberPath,
      );
      if (ops.length === 0) return;
      void transport
        .rpc("graph.apply", {
          graphId: latestRoot.id,
          baseVersion: latestRoot.version,
          idempotencyKey: `insp-unmount-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          commitMode: "draft",
          ops,
        })
        .catch(() => undefined);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const requestAiDraft = async (field: "persona" | "acceptance"): Promise<void> => {
    if (!selectedNode) return;
    const before = field === "persona"
      ? String(draft.persona ?? "")
      : (draft.outputContract?.acceptance ?? []).join("\n");
    setAiBusy(true);
    try {
      const res = await transport.rpc<{ draft: string; rationale?: string }>("assistant.draft_field", {
        graphId: topology.id,
        nodeUid: selectedNode.uid,
        field,
      });
      setAiDraft({ field, before, after: res.draft, ...(res.rationale ? { rationale: res.rationale } : {}) });
    } catch (err) {
      if (isMethodNotFoundError(err)) props.interactionStore.notify(pickLocale(locale, "当前本地服务版本暂不支持 AI 帮写，请更新应用后重试", "AI drafting is not supported by this daemon version; please update."), "warn");
      else props.interactionStore.notify(pickLocale(locale, `AI 帮写失败：${(err as Error).message}`, `AI draft failed: ${(err as Error).message}`), "error");
    } finally {
      setAiBusy(false);
    }
  };

  const adoptAiDraft = (): void => {
    if (!aiDraft) return;
    const baseDraft = draftRef.current;
    const next = aiDraft.field === "persona"
      ? { ...baseDraft, persona: aiDraft.after }
      : { ...baseDraft, outputContract: { ...(baseDraft.outputContract ?? { mode: "verdict" }), acceptance: aiDraft.after.split(/\n/).map((line) => line.trim()).filter(Boolean) } };
    draftRef.current = next;
    setDraft(next);
    stageSave(next, true);
    setAiDraft(null);
    props.interactionStore.notify(pickLocale(locale, "AI 草稿已采纳并保存至草稿", "AI draft applied and saved"), "success");
  };

  const effectivePortsCount = useMemo(() => {
    if (!selectedNode) return { inCount: 0, outCount: 0, isBoard: false, inputPorts: [] as PortDef[] };
    const isBoard =
      selectedNode.prefabId === "builtin:source-board" ||
      (Array.isArray(draft.references) && draft.references.some((r) => /\.excalidraw(\.md)?$/i.test(String(r))));
    const def = defaultPortsForNode(selectedNode.primitive, categoryForNode(selectedNode, prefab), {
      isBoard,
      sourceMode: draft.source?.mode,
    });
    const inputPorts = Array.isArray(draft.ports?.inputs) ? draft.ports.inputs : def.inputs;
    const inCount = inputPorts.length;
    const outCount = Array.isArray(draft.ports?.outputs) ? draft.ports.outputs.length : def.outputs.length;
    return { inCount, outCount, isBoard, inputPorts };
  }, [selectedNode, prefab, draft.ports, draft.references, draft.source?.mode]);

  return {
    props, locale, inter, selectedNode, topology, server,
    transport, entries, setEntries, entryIndex, setEntryIndex, draft,
    setDraft, draftRef, topologyRef, rootTopologyRef, chamberPathRef, onTopologyAppliedRef,
    boardDraft, setBoardDraft, busy, setBusy, gatePayload, setGatePayload,
    gateReason, setGateReason, gateBusy, setGateBusy, confirmDialog, applyFields,
    setApplyFields, rawListFields, setRawListFields, mounts, setMounts, mcpCatalog,
    setMcpCatalog, cliCatalog, setCliCatalog, builtinToolMeta, setBuiltinToolMeta, globalDesktopSettings,
    setGlobalDesktopSettings, attachmentUriDraft, setAttachmentUriDraft, previewAttachmentId, setPreviewAttachmentId, attachmentError,
    setAttachmentError, knNewTitle, setKnNewTitle, knNewContent, setKnNewContent, knNewAvoidRule,
    setKnNewAvoidRule, addControlOpen, setAddControlOpen, newCtrlLabel, setNewCtrlLabel, newCtrlType,
    setNewCtrlType, newCtrlBindPath, setNewCtrlBindPath, newCtrlOptions, setNewCtrlOptions, newCtrlShowOnCard,
    setNewCtrlShowOnCard, sliderLiveValues, setSliderLiveValues, numberDraftText, setNumberDraftText, saveState,
    setSaveState, advancedOpen, setAdvancedOpen, customToolsOpen, setCustomToolsOpen, toolOverridesOpen,
    setToolOverridesOpen, webFetchBusy, setWebFetchBusy, webFetchError, setWebFetchError, aiDraft,
    setAiDraft, aiBusy, setAiBusy, resettingSession, setResettingSession, sinkRerunBusy,
    setSinkRerunBusy, pendingRef, isComposingRef, editingFocusRef, saveInFlightRef, flushRef,
    lastUidRef, prefabsById, prefab, inherited, effective, inheritance,
    authorityPrefabsById, commanderIssues, waitingGate, stale, meta, currentEntry,
    viewNode, rawNodeError, nodeError, timeTravelTarget, buildRootOpsForNodeMutation, apply,
    flushPending, flushPendingDraft, stageSave, requestAiDraft, adoptAiDraft, effectivePortsCount
  };
}

export type InspectorCore = ReturnType<typeof useInspectorCore>;
