/**
 * Wave 3 · W3-4 三栏聚焦节点工作室（全屏覆层）。
 *
 * 布局契约：`.focus-studio` → `.focus-grid`
 *  - 左栏 28%：上游入边 / 入参端口要求 / 黑板切片
 *  - 中栏 40%：标题 / 角色(persona) / Provider·Model 联动 / 脚本 / 验收 / maxLoops
 *  - 右栏 32%：实时流 / 多轮槽位留档 / Git Diff
 *
 * ≤760px 退化为 `.focus-mobile-tabs`（入参 / 配置 / 输出&Diff）单栏。
 * 快捷键：Ctrl+S 保存、Alt+←/→ 相邻节点、Esc 关闭（脏草稿弹内联守卫）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { UiIcon } from "./icons.tsx";
import type {
  MediaAttachment,
  MediaAttachmentKind,
  ModelCatalogItem,
  MountAccess,
  MountEntry,
  NodeConfig,
  NodeInstance,
  NodeMountGrant,
  Prefab,
  SlotEntry,
  Topology,
} from "../types.ts";
import type { DaemonTransport } from "../api/transport.ts";
import type { InteractionStore } from "../store/interaction-store.ts";
import type { ServerTruthState } from "../store/server-truth.ts";
import { useInteraction } from "../store/hooks.ts";
import { canonicalDeepEqual, computeConfigSaveOps, deepMergeConfigField, resolvePrefabDefaults } from "../lib/prefab-diff.ts";
import { getNodeKindSpec } from "../lib/node-kind-registry.ts";
import { FocusConfigColumn } from "../features/editors/focus/FocusConfigColumn.tsx";
import { FocusInputsColumn } from "../features/editors/focus/FocusInputsColumn.tsx";
import { FocusOutputColumn } from "../features/editors/focus/FocusOutputColumn.tsx";
import {
  asRecord,
  findProviderOf,
  writePath,
  type FocusGuardState as GuardState,
  type FocusMobileTab as MobileTab,
  type FocusRightTab as RightTab,
} from "../features/editors/focus/focus-studio-helpers.ts";
import { CALCITE_MOUNTS_CHANGED_EVENT } from "../lib/desktop-bridge.ts";
import {
  MODEL_NOT_CONFIGURED_EVENT,
  RUN_STARTED_EVENT,
  adjacentNodeUid,
  buildRoundComparison,
  computeLineDiff,
  dirtyGuardDecision,
  filterLoadedModels,
  groupModelsByProvider,
  isModelNotConfiguredError,
  modelNotConfiguredDetail,
  topologyOrder,
  type PersistedToolTrace,
  type RunStartedDetail,
} from "./wave3-ui-logic.ts";

export interface NodeFocusStudioProps {
  server: Pick<ServerTruthState, "activeBranchId" | "activeRunView" | "providers" | "models" | "slotMetaMap" | "blackboard" | "workspaceGraphs">;
  topology: Topology;
  prefabs: Prefab[];
  transport: DaemonTransport;
  interactionStore: InteractionStore;
  onRefresh: () => Promise<void>;
  onOpenSettings: () => void;
}

const BASE_CONFIG: NodeConfig = {
  label: "节点",
  persona: "",
  toolMode: "readwrite",
  tools: [],
  references: [],
  outputContract: { mode: "text" },
  joinPolicy: "AND",
  retry: { maxAttempts: 1, backoffMs: 0, retryOn: [] },
  blackboardReads: [],
  blackboardWrites: [],
  workspaceIsolation: "shared",
  snapshotBeforeRun: false,
};

/* FOCUS_WARM_CSS 已迁至 styles/05-features/editors-and-focus.css（AG-01/AG-02 清零）。 */

export function NodeFocusStudio(props: NodeFocusStudioProps) {
  const { topology, server, transport, interactionStore } = props;
  const inter = useInteraction(interactionStore);
  const focusUid = inter.focusNodeUid;
  const node: NodeInstance | undefined = focusUid ? topology.nodes[focusUid] : undefined;

  const prefabsById = useMemo(
    () => Object.fromEntries(props.prefabs.map((prefab) => [prefab.id, prefab])),
    [props.prefabs],
  );
  const inherited = useMemo(() => {
    if (!node) return BASE_CONFIG as Partial<NodeConfig>;
    const { defaults } = resolvePrefabDefaults(node.prefabId, prefabsById);
    return deepMergeConfigField(BASE_CONFIG, defaults) as Partial<NodeConfig>;
  }, [node, prefabsById]);
  const effective = useMemo(
    () => (node ? (deepMergeConfigField(inherited, node.overrides) as Partial<NodeConfig>) : inherited),
    [node, inherited],
  );

  const [draft, setDraft] = useState<Partial<NodeConfig>>(() => structuredClone(effective));
  const [rightTab, setRightTab] = useState<RightTab>("slots");
  const [mobileTab, setMobileTab] = useState<MobileTab>("config");
  const [entries, setEntries] = useState<SlotEntry[]>([]);
  const [entryIndex, setEntryIndex] = useState(0);
  // W4-6：轮次对比左右选择（默认 #01 vs 最新轮）。
  const [leftRoundIndex, setLeftRoundIndex] = useState(0);
  const [rightRoundIndex, setRightRoundIndex] = useState(0);
  // W4-6：历史 Run 持久化工具留痕（内存实时流为空时回填）。
  const [persistedTraces, setPersistedTraces] = useState<PersistedToolTrace[]>([]);
  const [diffRows, setDiffRows] = useState<Array<Record<string, unknown>> | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [guard, setGuard] = useState<GuardState | null>(null);
  const [busy, setBusy] = useState(false);
  const [runningSingle, setRunningSingle] = useState(false);
  const [manualModel, setManualModel] = useState(false);
  const [maxLoopDraft, setMaxLoopDraft] = useState(topology.maxLoopCount);
  // W5-6：内联 AI 帮写/优化草稿（不直接写图，采纳后才进入本地草稿）。
  const [aiDraft, setAiDraft] = useState<{ field: "persona" | "acceptance" | "script"; text: string; rationale?: string } | null>(null);
  const [aiBusy, setAiBusy] = useState<"persona" | "acceptance" | "script" | null>(null);
  // W7：素材附件与外部挂载授权（仅对应原语展示）。
  const [mounts, setMounts] = useState<MountEntry[]>([]);
  const [attachmentUriDraft, setAttachmentUriDraft] = useState("");
  const guardRef = useRef<GuardState | null>(null);
  guardRef.current = guard;

  // 脏状态 = 草稿偏离「当前已保存有效配置」；绝不能把「override 恰好等于默认值」误判成脏。
  const dirty = useMemo(() => !canonicalDeepEqual(draft, effective), [draft, effective]);

  // 节点切换 / 图版本推进：重置草稿（保存成功后的新基线也走这里）。
  useEffect(() => {
    setDraft(structuredClone(effective));
    setManualModel(false);
    setDiffRows(null);
    setMaxLoopDraft(topology.maxLoopCount);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusUid, topology.version]);

  useEffect(() => {
    if (!focusUid) return;
    let live = true;
    transport
      .rpc<SlotEntry[]>("archive.list_entries", {
        graphId: topology.id,
        nodeUid: focusUid,
        branchId: server.activeBranchId,
      })
      .then((list) => {
        if (!live) return;
        setEntries(list ?? []);
        setEntryIndex(Math.max(0, (list?.length ?? 1) - 1));
      })
      .catch(() => {
        if (live) setEntries([]);
      });
    return () => {
      live = false;
    };
  }, [focusUid, topology.id, topology.version, server.activeBranchId, transport]);

  const order = useMemo(() => topologyOrder(topology), [topology]);

  const kindSpec = node ? getNodeKindSpec(node.primitive) : undefined;

  // W7：worker / judge 的外部挂载授权（旧 Daemon 缺 mounts.list 时静默降级为空）。
  useEffect(() => {
    if (!focusUid || !node || !getNodeKindSpec(node.primitive).showMountGrants) {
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
  }, [focusUid, node?.primitive, transport]);

  // W4-6：多轮槽位变化时把对比默认值重置为「首轮 vs 最新轮」。
  const latestRoundEntry = entries.length > 0 ? entries[entries.length - 1]?.entry : undefined;
  useEffect(() => {
    if (entries.length < 2) {
      setLeftRoundIndex(0);
      setRightRoundIndex(0);
      return;
    }
    setLeftRoundIndex(0);
    setRightRoundIndex(entries.length - 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusUid, entries.length, latestRoundEntry]);

  // W4-6：内存实时流为空时（刷新页面/回看历史 Run），用 `run.tools` 回填持久化工具留痕。
  const runId = server.activeRunView?.runId;
  const buffer = focusUid ? inter.liveStreams[focusUid] : undefined;
  const streamRunningForEffect = server.activeRunView?.nodes.find((item) => item.nodeUid === focusUid)?.status === "running";
  const hasLiveToolData = Boolean(
    buffer && (buffer.textChars > 0 || buffer.thinkingChars > 0 || buffer.toolCalls.length > 0),
  );
  useEffect(() => {
    if (!focusUid || !runId || streamRunningForEffect || hasLiveToolData) {
      setPersistedTraces([]);
      return;
    }
    let live = true;
    transport
      .rpc<PersistedToolTrace[]>("run.tools", { runId, nodeUid: focusUid })
      .then((lines) => {
        if (live) setPersistedTraces(Array.isArray(lines) ? lines : []);
      })
      .catch(() => {
        if (live) setPersistedTraces([]);
      });
    return () => {
      live = false;
    };
  }, [focusUid, runId, streamRunningForEffect, hasLiveToolData, transport]);

  const save = useCallback(async (): Promise<boolean> => {
    if (!node) return false;
    const latest = computeConfigSaveOps(draft, node, inherited);
    if (Object.keys(latest.patch).length === 0 && latest.unsetFields.length === 0) {
      interactionStore.notify("暂无需要保存的修改");
      return true;
    }
    setBusy(true);
    try {
      const prevVersion = topology.version;
      const res = await transport.rpc<{ ok: boolean; version?: number; message?: string }>("graph.apply", {
        graphId: topology.id,
        baseVersion: prevVersion,
        idempotencyKey: `focus-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        commitMode: "draft",
        ops: [{
          op: "patch_node_overrides",
          uid: node.uid,
          patch: latest.patch,
          ...(latest.unsetFields.length > 0 ? { unsetFields: latest.unsetFields } : {}),
        }],
      });
      if (!res.ok) {
        interactionStore.notify(res.message ?? "保存被拒绝", "error");
        return false;
      }
      interactionStore.pushUndoVersion(prevVersion);
      await props.onRefresh();
      interactionStore.notify("修改已保存", "success");
      return true;
    } catch (err) {
      if (isModelNotConfiguredError(err)) {
        window.dispatchEvent(new CustomEvent(MODEL_NOT_CONFIGURED_EVENT, { detail: modelNotConfiguredDetail(err) }));
      } else {
        interactionStore.notify((err as Error).message, "error");
      }
      return false;
    } finally {
      setBusy(false);
    }
  }, [draft, inherited, interactionStore, node, props, topology.id, topology.version, transport]);

  const doClose = useCallback((): void => {
    interactionStore.openFocusNode(null);
    setGuard(null);
  }, [interactionStore]);

  const switchNode = useCallback((nextUid: string): void => {
    interactionStore.openFocusNode(nextUid);
    setGuard(null);
  }, [interactionStore]);

  const requestClose = useCallback((): void => {
    if (dirtyGuardDecision("close", dirty) === "confirm") setGuard({ intent: "close" });
    else doClose();
  }, [dirty, doClose]);

  const navigate = useCallback((delta: -1 | 1): void => {
    if (!focusUid) return;
    const next = adjacentNodeUid(order, focusUid, delta);
    if (!next) {
      interactionStore.notify(delta < 0 ? "已经是第一个节点" : "已经是最后一个节点", "warn");
      return;
    }
    if (dirtyGuardDecision("navigate", dirty) === "confirm") setGuard({ intent: "navigate", pendingUid: next });
    else switchNode(next);
  }, [dirty, focusUid, interactionStore, order, switchNode]);

  const resolveGuard = useCallback(async (action: "save" | "discard" | "cancel"): Promise<void> => {
    const current = guardRef.current;
    if (!current) return;
    if (action === "cancel") {
      setGuard(null);
      return;
    }
    if (action === "save") {
      const ok = await save();
      if (!ok) return;
    }
    setGuard(null);
    if (current.intent === "close") doClose();
    else if (current.pendingUid) switchNode(current.pendingUid);
  }, [doClose, save, switchNode]);

  // 快捷键：Ctrl+S / Alt+←→ / Esc（中文 IME 组合态禁止误触关闭或切节点）。
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (!focusUid) return;
      if (event.isComposing || event.keyCode === 229) return;
      const mod = event.ctrlKey || event.metaKey;
      if (mod && !event.shiftKey && (event.key === "s" || event.key === "S")) {
        event.preventDefault();
        void save();
        return;
      }
      if (event.altKey && event.key === "ArrowLeft") {
        event.preventDefault();
        navigate(-1);
        return;
      }
      if (event.altKey && event.key === "ArrowRight") {
        event.preventDefault();
        navigate(1);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        if (guardRef.current) setGuard(null);
        else requestClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [focusUid, navigate, requestClose, save]);

  const runSingle = useCallback(async (): Promise<void> => {
    if (!node) return;
    setRunningSingle(true);
    try {
      const res = await transport.rpc<{ runId?: string }>("run.start", {
        graphId: topology.id,
        branchId: server.activeBranchId ?? "main",
        target: { mode: "run_single_node", nodeUid: node.uid },
      });
      if (res?.runId) {
        window.dispatchEvent(new CustomEvent<RunStartedDetail>(RUN_STARTED_EVENT, { detail: { runId: res.runId } }));
      }
      setRightTab("stream");
      setMobileTab("output");
      interactionStore.notify("单点试跑已启动", "success");
    } catch (err) {
      if (isModelNotConfiguredError(err)) {
        window.dispatchEvent(new CustomEvent(MODEL_NOT_CONFIGURED_EVENT, { detail: modelNotConfiguredDetail(err) }));
      } else {
        interactionStore.notify((err as Error).message, "error");
      }
    } finally {
      setRunningSingle(false);
    }
  }, [interactionStore, node, server.activeBranchId, topology.id, transport]);

  const saveMaxLoops = useCallback(async (): Promise<void> => {
    const value = Math.max(1, Math.min(20, Math.round(maxLoopDraft)));
    if (value === topology.maxLoopCount) return;
    setBusy(true);
    try {
      const res = await transport.rpc<{ ok: boolean; message?: string }>("graph.apply", {
        graphId: topology.id,
        baseVersion: topology.version,
        idempotencyKey: `maxloops-${Date.now()}`,
        commitMode: "draft",
        ops: [{ op: "update_graph_meta", patch: { maxLoopCount: value } }],
      });
      if (!res.ok) {
        interactionStore.notify(res.message ?? "循环次数保存被拒绝", "error");
        return;
      }
      interactionStore.pushUndoVersion(topology.version);
      await props.onRefresh();
      interactionStore.notify(`整条流程最多循环次数已更新为 ${value}`, "success");
    } catch (err) {
      interactionStore.notify((err as Error).message, "error");
    } finally {
      setBusy(false);
    }
  }, [interactionStore, maxLoopDraft, props, topology.id, topology.maxLoopCount, topology.version, transport]);

  const loadDiff = useCallback(async (): Promise<void> => {
    const entry = entries[entryIndex];
    const snapA = entry?.workspaceSnapBefore;
    const snapB = entry?.workspaceSnapAfter;
    if (!snapA || !snapB) {
      interactionStore.notify("该轮运行记录没有文件备份，无法对比文件改动", "warn");
      return;
    }
    setDiffLoading(true);
    try {
      const rows = await transport.rpc<Array<Record<string, unknown>>>("vcs.diff_snapshots", {
        snapRefA: snapA,
        snapRefB: snapB,
      });
      setDiffRows(rows ?? []);
    } catch (err) {
      interactionStore.notify(`文件改动加载失败：${(err as Error).message}`, "error");
    } finally {
      setDiffLoading(false);
    }
  }, [entries, entryIndex, interactionStore, transport]);

  if (!node || !focusUid) return null;

  const nodeKind = getNodeKindSpec(node.primitive);
  const sourceConfig = asRecord(draft.source);
  const sinkConfig = asRecord(draft.sink);
  const gateConfig = asRecord(draft.gate);
  const subgraphConfig = asRecord(draft.subgraph);
  const sourceAttachments: MediaAttachment[] = Array.isArray(sourceConfig.attachments)
    ? (sourceConfig.attachments as MediaAttachment[])
    : [];
  const mountGrants: NodeMountGrant[] = Array.isArray(draft.mountGrants)
    ? (draft.mountGrants as NodeMountGrant[])
    : [];

  const setSourceConfig = (next: Record<string, unknown>): void => {
    setDraftPath("source", { ...sourceConfig, ...next });
  };
  const setSinkConfig = (next: Record<string, unknown>): void => {
    setDraftPath("sink", { ...sinkConfig, ...next });
  };
  const setGateConfig = (next: Record<string, unknown>): void => {
    setDraftPath("gate", { ...gateConfig, ...next });
  };
  const focusAttachmentKind = (uri: string): MediaAttachmentKind => {
    const ext = uri.toLowerCase().split(/[?#]/)[0]!.split(".").pop() ?? "";
    if (["png", "jpg", "jpeg", "gif", "webp", "svg", "avif"].includes(ext)) return "image";
    if (["mp4", "webm", "mov"].includes(ext)) return "video";
    if (["mp3", "wav", "ogg", "m4a"].includes(ext)) return "audio";
    if (["txt", "md", "json", "yaml", "csv"].includes(ext)) return "text";
    return "file";
  };
  const addFocusAttachment = (): void => {
    const uri = attachmentUriDraft.trim();
    if (!uri) return;
    setSourceConfig({
      attachments: [
        ...sourceAttachments,
        {
          id: `att_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
          kind: focusAttachmentKind(uri),
          uri,
          mimeType: "application/octet-stream",
          name: uri.split("/").pop() ?? uri,
        },
      ],
    });
    setAttachmentUriDraft("");
  };
  const toggleFocusMountGrant = (mount: MountEntry, checked: boolean): void => {
    if (checked) {
      setDraftPath("mountGrants", [
        ...mountGrants.filter((grant) => grant.alias !== mount.alias),
        { alias: mount.alias, access: mount.access },
      ]);
    } else {
      setDraftPath("mountGrants", mountGrants.filter((grant) => grant.alias !== mount.alias));
    }
  };

  const setDraftPath = (path: string, value: unknown): void => {
    setDraft((previous) => writePath(previous as Record<string, unknown>, path, value) as Partial<NodeConfig>);
  };

  // ── W5-6 · 内联 AI 帮写/优化（assistant.draft_field，不直接写图） ──
  const draftFieldWithAi = async (field: "persona" | "acceptance" | "script"): Promise<void> => {
    if (!node || !focusUid || aiBusy) return;
    setAiBusy(field);
    try {
      const res = await transport.rpc<{ draft: string; rationale?: string }>("assistant.draft_field", {
        graphId: topology.id,
        nodeUid: focusUid,
        field,
      });
      if (!res?.draft) {
        interactionStore.notify("AI 没有返回可用草稿，请补充更多上下文后重试", "warn");
        return;
      }
      setAiDraft({ field, text: res.draft, rationale: res.rationale });
    } catch (err) {
      const code = (err as { code?: number }).code;
      if (code === -32601) {
        interactionStore.notify("当前本地服务版本暂不支持 AI 帮写，请更新应用后重试", "warn");
      } else {
        interactionStore.notify(`AI 帮写失败：${(err as Error).message}`, "error");
      }
    } finally {
      setAiBusy(null);
    }
  };

  const adoptAiDraft = (): void => {
    if (!aiDraft) return;
    if (aiDraft.field === "persona") setDraftPath("persona", aiDraft.text);
    else if (aiDraft.field === "script") {
      setDraftPath("script", { ...asRecord(draft.script), command: aiDraft.text });
    } else {
      setDraftPath("outputContract", {
        ...asRecord(draft.outputContract),
        acceptance: aiDraft.text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean),
      });
    }
    setAiDraft(null);
    interactionStore.notify("已采纳 AI 草稿到编辑区，记得保存修改", "success");
  };

  // ── 左栏数据 ───────────────────────────────────────────────
  const incomingEdges = Object.values(topology.edges).filter((edge) => edge.to === focusUid && edge.enabled);
  const currentEntry = entries[entryIndex] ?? entries[entries.length - 1];
  const blackboardKeys = (effective.blackboardReads ?? []) as string[];

  // ── 中栏数据 ───────────────────────────────────────────────
  const providerNames = Object.fromEntries(server.providers.map((provider) => [provider.id, provider.name]));
  // W6-5：节点模型下拉只列「已载入可用模型」，绝不再混入未配 Key 的海量目录。
  const loadedModels = filterLoadedModels(server.models);
  const groupedModels = groupModelsByProvider(loadedModels, providerNames);
  const currentModel = String(draft.model ?? "");
  const currentProvider = String(draft.provider ?? "");
  const modelValue = currentModel
    ? `${currentProvider || findProviderOf(server.models, currentModel) || ""}::${currentModel}`
    : "";
  const modelInCatalog = loadedModels.some(
    (model) => model.id === currentModel && (model.providerId === currentProvider || !currentProvider),
  );
  const loadedModelCount = loadedModels.length;
  const showModelGuide = server.models.length > 0 && loadedModels.length === 0;
  const manualModelVisible = manualModel || server.models.length === 0;
  const acceptance = Array.isArray(asRecord(draft.outputContract).acceptance)
    ? (asRecord(draft.outputContract).acceptance as unknown[]).map(String)
    : [];
  const script = asRecord(draft.script);

  const nodeLabel = String(effective.label ?? node.uid);
  const runningNode = server.activeRunView?.nodes.find((item) => item.nodeUid === focusUid);
  const stream = inter.liveStreams[focusUid];
  const streamRunning = runningNode?.status === "running";

  // ── W4-6 轮次对比数据 ─────────────────────────────────────
  const leftRound = entries[leftRoundIndex] ?? entries[0];
  const rightRound = entries[rightRoundIndex] ?? entries[entries.length - 1];
  const roundComparison = leftRound && rightRound ? buildRoundComparison(leftRound, rightRound) : null;
  const roundDiffRows = leftRound && rightRound
    ? computeLineDiff(leftRound.output.content ?? "", rightRound.output.content ?? "")
    : [];
  // 上游打回原因：入边为 reject 的节点，取其最新运行记录的结论与原因。
  const upstreamRejectReasons = Object.values(topology.edges)
    .filter((edge) => edge.to === focusUid && edge.kind === "reject" && edge.enabled)
    .map((edge) => {
      const upNode = topology.nodes[edge.from];
      const upName = String(
        upNode ? (upNode.overrides.label ?? prefabsById[upNode.prefabId ?? ""]?.name ?? edge.from) : edge.from,
      );
      const record = server.slotMetaMap[edge.from]?.latestRecord;
      const reason = typeof record?.output.reason === "string" ? record.output.reason.trim() : "";
      if (record?.output.verdict === "REJECT" && reason) return `${upName} · ${reason}`;
      return reason ? `${upName} · ${reason}` : "";
    })
    .filter(Boolean);

  const templateDisplayName = node.prefabId ? (prefabsById[node.prefabId]?.name ?? "自定义节点") : "自定义节点";

  return (
    <div
      className="focus-studio"
      data-testid="node-focus-studio"
      data-mobile-tab={mobileTab}
      role="dialog"
      aria-label={`${nodeLabel} 聚焦工作室`}
      onClick={(event) => {
        // 仅点击遮罩/根空白区才关闭；内部卡片与顶栏拦截冒泡，杜绝右栏 Tab 误关。
        if (event.target === event.currentTarget) requestClose();
      }}
    >
      <header className="focus-topbar" onClick={(event) => event.stopPropagation()}>
        <span className={`prim ${node.primitive}`}>{nodeKind.label}</span>
        <div className="focus-title">
          <strong>{nodeLabel}</strong>
          <span className="subtle">{templateDisplayName}</span>
        </div>
        <span className={`focus-dirty-pill ${dirty ? "on" : ""}`}>{dirty ? <><UiIcon name="record" size={8} /> 未保存修改</> : "已同步"}</span>
        <div className="focus-nav">
          <button type="button" className="btn tiny" onClick={() => navigate(-1)} title="上一个节点（Alt+←）"><UiIcon name="chevron-left" size={10} /> 上一个</button>
          <button type="button" className="btn tiny" onClick={() => navigate(1)} title="下一个节点（Alt+→）">下一个 <UiIcon name="chevron-right" size={10} /></button>
        </div>
        <button type="button" className="btn tiny primary" disabled={runningSingle} onClick={() => void runSingle()}>
          <UiIcon name="play" size={11} /> 单点试跑
        </button>
        <button type="button" className="btn tiny ghost" data-testid="focus-save-btn" onClick={() => void save()} disabled={!dirty || busy} title="Ctrl+S">
          保存修改
        </button>
        <button type="button" className="focus-close" data-testid="focus-close-btn" aria-label="关闭聚焦工作室（Esc）" onClick={requestClose}><UiIcon name="close" size={13} /></button>
      </header>

      <nav className="focus-mobile-tabs" role="tablist" aria-label="聚焦工作室分栏">
        {([["inputs", "上游输入"], ["config", "节点设置"], ["output", "运行结果"]] as const).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={mobileTab === id}
            className={mobileTab === id ? "on" : ""}
            onClick={() => setMobileTab(id)}
          >
            {label}
          </button>
        ))}
      </nav>

      <div className="focus-grid" onClick={(event) => event.stopPropagation()}>
        <FocusInputsColumn
          incomingEdges={incomingEdges}
          server={server}
          currentEntry={currentEntry}
          topology={topology}
          prefabsById={prefabsById}
          blackboardKeys={blackboardKeys}
        />

        <FocusConfigColumn
          node={node}
          nodeKind={nodeKind}
          draft={draft}
          setDraftPath={setDraftPath}
          maxLoopDraft={maxLoopDraft}
          setMaxLoopDraft={setMaxLoopDraft}
          topology={topology}
          busy={busy}
          saveMaxLoops={saveMaxLoops}
          sourceConfig={sourceConfig}
          setSourceConfig={setSourceConfig}
          attachmentUriDraft={attachmentUriDraft}
          setAttachmentUriDraft={setAttachmentUriDraft}
          addFocusAttachment={addFocusAttachment}
          sourceAttachments={sourceAttachments}
          showModelGuide={showModelGuide}
          onOpenSettings={props.onOpenSettings}
          modelValue={modelValue}
          currentModel={currentModel}
          currentProvider={currentProvider}
          modelInCatalog={modelInCatalog}
          groupedModels={groupedModels}
          manualModel={manualModel}
          setManualModel={setManualModel}
          manualModelVisible={manualModelVisible}
          loadedModelCount={loadedModelCount}
          aiBusy={aiBusy}
          draftFieldWithAi={draftFieldWithAi}
          script={script}
          gateConfig={gateConfig}
          setGateConfig={setGateConfig}
          sinkConfig={sinkConfig}
          setSinkConfig={setSinkConfig}
          subgraphConfig={subgraphConfig}
          server={server}
          acceptance={acceptance}
          aiDraft={aiDraft}
          setAiDraft={setAiDraft}
          adoptAiDraft={adoptAiDraft}
          mounts={mounts}
          mountGrants={mountGrants}
          toggleFocusMountGrant={toggleFocusMountGrant}
        />

        <FocusOutputColumn
          focusUid={focusUid}
          rightTab={rightTab}
          setRightTab={setRightTab}
          stream={stream}
          streamRunning={streamRunning}
          persistedTraces={persistedTraces}
          entries={entries}
          entryIndex={entryIndex}
          setEntryIndex={setEntryIndex}
          currentEntry={currentEntry}
          diffRows={diffRows}
          diffLoading={diffLoading}
          loadDiff={loadDiff}
          leftRoundIndex={leftRoundIndex}
          setLeftRoundIndex={setLeftRoundIndex}
          rightRoundIndex={rightRoundIndex}
          setRightRoundIndex={setRightRoundIndex}
          leftRound={leftRound}
          rightRound={rightRound}
          roundComparison={roundComparison}
          roundDiffRows={roundDiffRows}
          upstreamRejectReasons={upstreamRejectReasons}
        />
      </div>

      {guard && (
        <div className="focus-dirty-guard" role="alert">
          <b>有未保存修改</b>
          <span>{guard.intent === "close" ? "关闭工作室前" : "切换相邻节点前"}请选择：</span>
          <button type="button" className="btn small primary" onClick={() => void resolveGuard("save")}>保存并继续</button>
          <button type="button" className="btn small warn" onClick={() => void resolveGuard("discard")}>放弃修改</button>
          <button type="button" className="btn small ghost" onClick={() => void resolveGuard("cancel")}>取消</button>
        </div>
      )}
    </div>
  );
}
