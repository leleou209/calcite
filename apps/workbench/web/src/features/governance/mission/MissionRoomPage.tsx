import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Governance } from "@calcite/contract";
import { governanceApiFromTransport } from "../../../api/daemon-client.ts";
import type { AssistantThreadSummary, DaemonTransport } from "../../../api/transport.ts";
import { UiIcon } from "../../../components/icons.tsx";
import {
  buildGovernanceStartRequest,
  buildReviewTarget,
  checkReviewTarget,
  classifyGovernanceError,
  computeGovernanceActions,
  createGovernanceFilter,
  governanceBalances,
  governanceDomainKey,
  parseOptionalDeadlineMinutes,
  projectGovernanceWorkspace,
  type GovernanceActionId,
} from "../../../lib/governance-view.ts";
import { governanceDomainForCanvas } from "../../../lib/governance-wiring.ts";
import { pickLocale, useLocale } from "../../../lib/i18n.ts";
import type { ServerTruthState } from "../../../store/server-truth.ts";
import {
  defaultControlReason,
  defaultStartCriteria,
  newGovernanceActionKey,
} from "../panel/GovernancePanelHelpers.ts";
import { TERMINAL_ORDER_STATUSES } from "../state/labels.ts";
import {
  MissionBoardFeed,
  normalizeBoardMessages,
  normalizeTimelineEntries,
  type MissionBoardMessage,
  type MissionLiveStreamItem,
  type MissionMentionOption,
  type MissionTimelineEntry,
} from "./MissionBoardFeed.tsx";
import { MissionEvidenceInspector } from "./MissionEvidenceInspector.tsx";
import { MissionLauncherHeader } from "./MissionLauncherHeader.tsx";
import { MissionRosterPane } from "./MissionRosterPane.tsx";
import { applyOrderUsageDelta, useMissionRoomStream } from "./useMissionRoomStream.ts";
import type {
  MissionFormationPreset,
  MissionFormationPresetId,
} from "./mission-presets.ts";
import {
  MISSION_RPC,
  collectSubtreeOrderIds,
  computeOrderWorktreeSummary,
  extractLandConflicts,
  findRootOrderId,
  resolveMissionCabinet,
  type EphemeralWorkerView,
  type ExtendedGovernanceView,
  type MissionCabinetFile,
  type MissionConflictEntry,
  type MissionLandOrderResult,
  type MissionOrderUsageSummary,
  type MissionWorktreeLease,
} from "./mission-types.ts";
import "../../../styles/05-features/mission-room.css";

export interface MissionRoomPageProps {
  transport: DaemonTransport;
  server: ServerTruthState;
  projectName?: string;
  initialView?: Governance.View | null;
  onLocateNode?: (nodeUid: string) => void;
  onOpenGraphTab?: (graphId: string) => void;
  onOpenAssistant?: (prefill?: string) => void;
  onOpenSettings?: () => void;
}

function extractVaultText(res: unknown): string | null {
  if (!res || typeof res !== "object") return null;
  const rec = res as Record<string, unknown>;
  if (typeof rec.content === "string") return rec.content;
  if (typeof rec.text === "string") return rec.text;
  if (rec.file && typeof rec.file === "object") {
    const fileRec = rec.file as Record<string, unknown>;
    if (typeof fileRec.content === "string") return fileRec.content;
  }
  return null;
}

export function MissionRoomPage({
  transport,
  server,
  projectName,
  initialView = null,
  onLocateNode,
  onOpenSettings,
}: MissionRoomPageProps) {
  const [locale] = useLocale();
  const L = useCallback((zh: string, en: string): string => pickLocale(locale, zh, en), [locale]);
  const api = useMemo(() => governanceApiFromTransport(transport), [transport]);

  const domain = useMemo<Governance.Domain | null>(() => {
    const fromCanvas = governanceDomainForCanvas(
      server.activeGraphId ?? server.topology?.id ?? null,
      server.activeBranchId,
    );
    return (
      fromCanvas ??
      (initialView ? { rootGraphId: initialView.rootGraphId, branchId: initialView.branchId } : null)
    );
  }, [server.activeGraphId, server.topology?.id, server.activeBranchId, initialView]);

  const domainKey = domain ? governanceDomainKey(domain) : "";
  const [view, setView] = useState<ExtendedGovernanceView | null>(() =>
    initialView ? (initialView as ExtendedGovernanceView) : null,
  );
  const [timeline, setTimeline] = useState<MissionTimelineEntry[]>([]);
  const [localBoardPosts, setLocalBoardPosts] = useState<MissionBoardMessage[]>([]);
  const [liveStreams, setLiveStreams] = useState<MissionLiveStreamItem[]>([]);
  const [liveToolsByActor, setLiveToolsByActor] = useState<Record<string, string>>({});
  const [liveUsageByOrder, setLiveUsageByOrder] = useState<Record<string, MissionOrderUsageSummary>>({});
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(initialView?.orders[0]?.id ?? null);
  const [loading, setLoading] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [notice, setNotice] = useState<{ tone: "ok" | "warn" | "err"; text: string } | null>(null);
  const [mobileInspectorOpen, setMobileInspectorOpen] = useState(false);
  const [landConflicts, setLandConflicts] = useState<MissionConflictEntry[]>([]);
  const [landError, setLandError] = useState<string | null>(null);

  const [goal, setGoal] = useState("");
  const [activePresetId, setActivePresetId] = useState<MissionFormationPresetId | null>(null);
  const [presetLimits, setPresetLimits] = useState<Governance.Limits | null>(null);
  const [teamMode, setTeamMode] = useState<"auto" | "canvas">("auto");
  const [allowDelegation, setAllowDelegation] = useState(true);
  const [humanFinalReview, setHumanFinalReview] = useState(true);
  const [allowConcurrent, setAllowConcurrent] = useState(true);
  const [criteriaText, setCriteriaText] = useState(() => defaultStartCriteria(locale));
  const [deadlineMinutes, setDeadlineMinutes] = useState("");
  const [allowedPrefabs, setAllowedPrefabs] = useState(
    "builtin:commander, builtin:engineer, builtin:inspector, builtin:reader",
  );
  const [boardDraft, setBoardDraft] = useState("");
  const [postingBoard, setPostingBoard] = useState(false);
  const prevLocaleRef = useRef(locale);
  const prevDomainKeyRef = useRef(domainKey);
  const refreshSeqRef = useRef(0);

  useEffect(() => {
    if (prevLocaleRef.current === locale) return;
    const prev = prevLocaleRef.current;
    prevLocaleRef.current = locale;
    setCriteriaText((cur) => (cur === defaultStartCriteria(prev) ? defaultStartCriteria(locale) : cur));
  }, [locale]);

  useEffect(() => {
    setLandConflicts([]);
    setLandError(null);
  }, [selectedOrderId]);

  const refreshData = useCallback(async (): Promise<void> => {
    if (!domain) return;
    const reqSeq = ++refreshSeqRef.current;
    setLoading(true);
    try {
      const [nextView, timelineRes] = await Promise.all([
        api.view({ ...domain, limit: 50 }),
        transport
          .rpc<{ entries?: unknown[] }>("governance.timeline", { ...domain, limit: 80 })
          .catch((err) => {
            void err;
            return null;
          }),
      ]);
      if (reqSeq !== refreshSeqRef.current) return;
      const ext = nextView as ExtendedGovernanceView;
      setView(ext);
      setLiveUsageByOrder({});
      setSelectedOrderId((cur) =>
        cur && ext.orders.some((o) => o.id === cur) ? cur : (ext.orders[0]?.id ?? null),
      );
      if (timelineRes && Array.isArray(timelineRes.entries)) {
        setTimeline(normalizeTimelineEntries(timelineRes.entries));
      }
    } catch (err) {
      if (reqSeq !== refreshSeqRef.current) return;
      if (!initialView) setNotice({ tone: "err", text: classifyGovernanceError(err, locale).title });
    } finally {
      if (reqSeq === refreshSeqRef.current) setLoading(false);
    }
  }, [api, domain, transport, locale, initialView]);

  useEffect(() => {
    const domainChanged = prevDomainKeyRef.current !== domainKey;
    prevDomainKeyRef.current = domainKey;
    if (domainChanged || !domain) {
      refreshSeqRef.current += 1;
      setLocalBoardPosts([]);
      setLiveStreams([]);
      setLiveToolsByActor({});
      setLiveUsageByOrder({});
      setLandConflicts([]);
      setLandError(null);
      setNotice(null);
      setBoardDraft("");
    }
    if (!domain) {
      setView(null);
      setTimeline([]);
      setSelectedOrderId(null);
      setLoading(false);
      return;
    }
    if (!initialView) void refreshData();
  }, [domainKey, refreshData, initialView, domain]);

  const handleToolUpdate = useCallback((actor: string, toolName: string | null): void => {
    setLiveToolsByActor((prev) => {
      const next = { ...prev };
      if (toolName) next[actor] = toolName;
      else delete next[actor];
      return next;
    });
  }, []);

  const handleUsageDelta = useCallback(
    (delta: { orderId: string; inputTokens: number; outputTokens: number; estimatedUsd: number }): void => {
      setLiveUsageByOrder((prev) => applyOrderUsageDelta(prev, delta));
    },
    [],
  );

  const handleStreamItem = useCallback((item: MissionLiveStreamItem, mergeDelta: boolean): void => {
    setLiveStreams((prev) => {
      if (mergeDelta) {
        const last = prev[prev.length - 1];
        if (last && last.kind === "delta" && last.orderId === item.orderId && last.actor === item.actor) {
          return [...prev.slice(0, -1), { ...last, text: `${last.text}${item.text}`, at: item.at }];
        }
      }
      return [...prev.slice(-60), item];
    });
  }, []);

  useMissionRoomStream({
    domain,
    transport,
    locale,
    onRefresh: refreshData,
    onToolUpdate: handleToolUpdate,
    onUsageDelta: handleUsageDelta,
    onStreamItem: handleStreamItem,
  });

  const baseView = view as Governance.View | null;
  const workspace = useMemo(
    () => (baseView ? projectGovernanceWorkspace(baseView, createGovernanceFilter(), locale) : null),
    [baseView, locale],
  );
  const selectedCard = workspace?.orders.find((c) => c.order.id === selectedOrderId) ?? null;
  const selectedOrder = selectedCard?.order ?? null;
  const activeReport =
    selectedOrder && view && selectedOrder.activeReportId
      ? view.pending.find((p) => p.orderId === selectedOrder.id && p.report.id === selectedOrder.activeReportId)?.report
      : undefined;
  const reviewTarget = buildReviewTarget(baseView, selectedOrderId);
  const reviewCheck = checkReviewTarget(baseView, reviewTarget, locale);

  const actionById = useMemo(() => {
    const buttons = computeGovernanceActions({
      view: baseView,
      orderId: selectedOrderId,
      reviewTarget,
      decision: { kind: "accept" },
      budgetAvailable: false,
      inFlight: mutating ? (["pause", "resume", "review.accept"] as GovernanceActionId[]) : [],
      locale,
    });
    return new Map(buttons.map((b) => [b.id, b]));
  }, [baseView, selectedOrderId, reviewTarget, mutating, locale]);

  const orderTree = useMemo(() => {
    const orders = view?.orders ?? [];
    const byId = new Set(orders.map((o) => o.id));
    const childrenByParent = new Map<string, Governance.Order[]>();
    const roots: Governance.Order[] = [];
    for (const o of orders) {
      const pid = o.parent?.orderId;
      if (pid && byId.has(pid)) {
        const list = childrenByParent.get(pid) ?? [];
        list.push(o);
        childrenByParent.set(pid, list);
      } else {
        roots.push(o);
      }
    }
    return { roots, childrenByParent };
  }, [view?.orders]);

  const activeRootId = useMemo(
    () => findRootOrderId(view?.orders ?? [], selectedOrderId) ?? orderTree.roots[0]?.id ?? null,
    [view?.orders, selectedOrderId, orderTree.roots],
  );
  const hasActiveRootMission = useMemo(
    () => orderTree.roots.some((r) => !TERMINAL_ORDER_STATUSES.has(r.status)),
    [orderTree.roots],
  );

  const activeRootScopeIds = useMemo(() => {
    if (!activeRootId || !view?.orders) return new Set<string>();
    return new Set(collectSubtreeOrderIds(view.orders, activeRootId));
  }, [activeRootId, view?.orders]);

  const ephemeralWorkers = useMemo<EphemeralWorkerView[]>(() => {
    const all = Array.isArray(view?.ephemeralWorkers) ? [...view.ephemeralWorkers] : [];
    if (orderTree.roots.length <= 1 || activeRootScopeIds.size === 0) return all;
    return all.filter((w) => activeRootScopeIds.has(w.orderId));
  }, [view?.ephemeralWorkers, orderTree.roots.length, activeRootScopeIds]);

  const boardMessages = useMemo(() => {
    const byId = new Map<string, MissionBoardMessage>();
    for (const m of normalizeBoardMessages(view?.boardMessages)) byId.set(m.id, m);
    for (const m of localBoardPosts) if (!byId.has(m.id)) byId.set(m.id, m);
    return [...byId.values()];
  }, [view?.boardMessages, localBoardPosts]);

  const mentionOptions = useMemo<MissionMentionOption[]>(() => {
    const out: MissionMentionOption[] = [{ id: "all", label: L("全体成员", "All Members"), role: "all" }];
    const seen = new Set<string>(["all"]);
    for (const m of view?.members ?? []) {
      const uid = m.key.nodeUid;
      if (!uid || seen.has(uid)) continue;
      seen.add(uid);
      const owning = view?.orders.find((o) => o.assignee.kind === "commander" && o.assignee.nodeUid === uid);
      out.push({
        id: uid,
        label: m.memberRef || uid,
        role: m.commanderId ? "commander" : "worker",
        ...(owning ? { orderId: owning.id } : {}),
      });
    }
    for (const w of ephemeralWorkers) {
      if (seen.has(w.workerId)) continue;
      seen.add(w.workerId);
      out.push({ id: w.workerId, label: w.label, role: "ephemeral", orderId: w.orderId, busy: w.status === "working" });
    }
    return out;
  }, [view, ephemeralWorkers, L]);

  const usageForOrder = useCallback(
    (orderId: string): MissionOrderUsageSummary | null => {
      const live = liveUsageByOrder[orderId];
      let inputTokens = live?.inputTokens ?? 0;
      let outputTokens = live?.outputTokens ?? 0;
      let estimatedUsd = live?.estimatedUsd ?? 0;
      for (const call of view?.modelCalls ?? []) {
        if (call.accountId !== orderId) continue;
        inputTokens += call.inputTokens ?? 0;
        outputTokens += call.outputTokens ?? 0;
        estimatedUsd += (call.actualMicros ?? call.estimatedMicros ?? 0) / 1_000_000;
      }
      const metered = view?.orderCostByOrder?.[orderId];
      if (metered && estimatedUsd === 0 && metered.estimatedUsd > 0) estimatedUsd = metered.estimatedUsd;
      const bal = governanceBalances(baseView).find((b) => b.orderId === orderId);
      if (bal && estimatedUsd === 0 && bal.spent > 0) estimatedUsd = bal.spent / 1_000_000;
      return inputTokens === 0 && outputTokens === 0 && estimatedUsd === 0
        ? null
        : { inputTokens, outputTokens, estimatedUsd };
    },
    [liveUsageByOrder, view, baseView],
  );

  const selectedScopeOrderIds = useMemo(
    () => (selectedOrderId && view?.orders ? collectSubtreeOrderIds(view.orders, selectedOrderId) : []),
    [selectedOrderId, view?.orders],
  );

  const selectedWorktrees = useMemo<MissionWorktreeLease[]>(() => {
    if (!selectedOrderId || !Array.isArray(view?.worktreeLeases)) return [];
    const scopeSet = new Set(selectedScopeOrderIds);
    return view.worktreeLeases.filter((w) => scopeSet.has(w.orderId));
  }, [selectedOrderId, selectedScopeOrderIds, view?.worktreeLeases]);

  const selectedOrderWorktreeSummary = useMemo(
    () => computeOrderWorktreeSummary(selectedOrderId, selectedScopeOrderIds, selectedWorktrees, view),
    [selectedOrderId, selectedScopeOrderIds, selectedWorktrees, view],
  );

  const selectedMissionCabinet = useMemo(
    () => resolveMissionCabinet(view, selectedOrderId, activeRootId),
    [view, selectedOrderId, activeRootId],
  );

  const proofExcerpts = useMemo<Record<string, string>>(() => {
    const ev = selectedOrderId && view?.reviewEvidenceByOrder ? view.reviewEvidenceByOrder[selectedOrderId] : null;
    if (!ev || !Array.isArray(ev.items)) return {};
    return Object.fromEntries(
      ev.items
        .filter((i): i is { ref: string; excerpt: string } => Boolean(i.ref && i.excerpt))
        .map((i) => [i.ref, i.excerpt]),
    );
  }, [selectedOrderId, view?.reviewEvidenceByOrder]);

  const handleSelectPreset = (preset: MissionFormationPreset): void => {
    setActivePresetId(preset.id);
    setPresetLimits(preset.limits);
    setTeamMode(preset.allowCreation ? "auto" : "canvas");
    setAllowDelegation(preset.allowDelegation);
    setHumanFinalReview(preset.humanFinalReview);
    setAllowedPrefabs(preset.allowedPrefabs);
    setCriteriaText(preset.criteriaText);
  };

  const runMutation = async (fn: () => Promise<string | null>): Promise<void> => {
    setMutating(true);
    setNotice(null);
    try {
      const okMsg = await fn();
      if (okMsg) setNotice({ tone: "ok", text: okMsg });
      await refreshData();
    } catch (err) {
      setNotice({ tone: "err", text: classifyGovernanceError(err, locale).title });
    } finally {
      setMutating(false);
    }
  };

  const handleLaunch = async (): Promise<void> => {
    if (!domain) {
      setNotice({ tone: "warn", text: L("请先打开一条产线。", "Open a pipeline first.") });
      return;
    }
    const objective = goal.trim();
    if (!objective) return;
    const deadlineCheck = parseOptionalDeadlineMinutes(deadlineMinutes, Date.now(), locale);
    if (!deadlineCheck.ok) {
      setNotice({ tone: "warn", text: deadlineCheck.error });
      return;
    }
    const useConcurrent = hasActiveRootMission && allowConcurrent;
    await runMutation(async () => {
      let threadId: string | null = null;
      try {
        const existing = await transport.rpc<AssistantThreadSummary[]>("assistant.list_threads", {
          graphId: domain.rootGraphId,
        });
        threadId = (Array.isArray(existing) && existing[0]?.threadId) || null;
        if (!threadId) {
          const created = await transport.rpc<AssistantThreadSummary>("assistant.create_thread", {
            graphId: domain.rootGraphId,
            title: objective.slice(0, 48),
          });
          threadId = created?.threadId ?? null;
        }
      } catch (err) {
        if (transport.mode === "demo") {
          void err;
          threadId = "thread-demo-1";
        } else {
          throw err;
        }
      }
      if (!threadId && transport.mode === "demo") threadId = "thread-demo-1";
      if (!threadId) throw new Error(L("无法自动绑定助手会话", "Could not auto-bind assistant session"));
      const request = buildGovernanceStartRequest({
        threadId,
        objective,
        criteriaText: criteriaText.trim() ? criteriaText : defaultStartCriteria(locale),
        deadlineMinutes,
        mode: "bounded",
        allowedPrefabsText: allowedPrefabs,
        allowCreation: teamMode === "auto",
        allowDelegation,
        humanFinalReview,
        ...(useConcurrent ? { allowConcurrent: true } : {}),
        ...(presetLimits ? { limits: presetLimits } : {}),
      });
      if (!request) {
        throw new Error(L("请检查验收标准与允许能力配置", "Invalid criteria or capability policy"));
      }
      const idempotencyKey = newGovernanceActionKey("mission.start");
      const res = useConcurrent
        ? await transport.rpc<{ orderId: string; revision: number }>("governance.start", {
            ...domain,
            ...request,
            allowConcurrent: true,
            idempotencyKey,
          })
        : await api.start({ ...domain, ...request, idempotencyKey });
      setGoal("");
      setSelectedOrderId(res.orderId);
      return L(`任务已发起：${res.orderId}`, `Mission launched: ${res.orderId}`);
    });
  };

  const handleControl = (order: Governance.Order, action: "pause" | "resume"): void => {
    if (!domain || mutating) return;
    void runMutation(async () => {
      await api.control({
        ...domain,
        orderId: order.id,
        expectedRevision: order.revision,
        idempotencyKey: newGovernanceActionKey(`mission.${action}`),
        action,
        reason: defaultControlReason(action, locale),
      });
      return action === "pause" ? L(`已暂停 ${order.id}`, `Paused ${order.id}`) : L(`已恢复 ${order.id}`, `Resumed ${order.id}`);
    });
  };

  const handleBoardPost = async (payload: { text: string; mentions: string[]; targetOrderId?: string }): Promise<void> => {
    if (!domain) return;
    setPostingBoard(true);
    setNotice(null);
    const kind = payload.mentions.length > 0 ? "steer" : "update";
    try {
      const res = await transport.rpc<{ message?: Record<string, unknown>; wokenOrderIds?: string[] }>(
        "governance.board_post",
        {
          ...domain,
          ...(payload.targetOrderId ? { orderId: payload.targetOrderId } : {}),
          kind,
          body: payload.text,
          mentions: payload.mentions,
        },
      );
      if (!res?.message) {
        setLocalBoardPosts((prev) => [
          ...prev,
          {
            id: `local-${Date.now().toString(36)}`,
            ...(payload.targetOrderId ? { orderId: payload.targetOrderId } : {}),
            sender: L("用户", "User"),
            mentions: payload.mentions,
            body: payload.text,
            kind: L("引导", "Steer"),
            at: Date.now(),
          },
        ]);
      }
      setBoardDraft("");
      await refreshData();
    } catch (err) {
      setNotice({ tone: "err", text: classifyGovernanceError(err, locale).title });
    } finally {
      setPostingBoard(false);
    }
  };

  const handleReview = (kind: "accept" | "supplement" | "rework", reason: string, criterionIds: string[]): void => {
    if (!domain || !selectedOrder || !reviewTarget || mutating) return;
    void runMutation(async () => {
      const decision: Governance.Decision =
        kind === "accept" ? { kind: "accept" } : { kind, reason, criterionIds };
      await api.review({
        ...domain,
        orderId: selectedOrder.id,
        expectedRevision: selectedOrder.revision,
        idempotencyKey: newGovernanceActionKey(`mission.review.${kind}`),
        attempt: reviewTarget.attempt,
        reportId: reviewTarget.reportId,
        reportSeq: reviewTarget.reportSeq,
        decision,
      });
      return L("验收裁决已提交。", "Review verdict submitted.");
    });
  };

  const handleWorktreeOp = (op: "land" | "discard", runId: string): void => {
    if (!domain || mutating) return;
    setLandConflicts([]);
    setLandError(null);
    void runMutation(async () => {
      await transport.rpc(op === "land" ? MISSION_RPC.landWorktree : MISSION_RPC.discardWorktree, { ...domain, runId });
      return op === "land"
        ? L(`已合入工作区：${runId}`, `Landed worktree: ${runId}`)
        : L(`已丢弃副本：${runId}`, `Discarded worktree: ${runId}`);
    });
  };

  const handleLandOrder = (orderId: string, orderIds: string[]): void => {
    if (!domain || mutating) return;
    setLandConflicts([]);
    setLandError(null);
    void (async () => {
      setMutating(true);
      setNotice(null);
      try {
        const res = await transport.rpc<MissionLandOrderResult>(MISSION_RPC.landOrderWorktrees, {
          ...domain,
          orderId,
          orderIds,
        });
        if (res && res.ok === false) {
          const conflicts = extractLandConflicts(res);
          const msg =
            res.reason ||
            res.error ||
            res.message ||
            L("整单合入存在冲突，主工作区未受污染。", "Order landing encountered conflicts; main workspace is unchanged.");
          setLandConflicts(conflicts);
          setLandError(msg);
          setNotice({ tone: "err", text: msg });
        } else {
          const count = res?.landedRunIds?.length ?? res?.landedCount ?? selectedWorktrees.length;
          setNotice({
            tone: "ok",
            text: L(`已一键合入整单（${count} 个工作区）`, `Landed entire order (${count} worktree(s))`),
          });
          await refreshData();
        }
      } catch (err) {
        const msg = err instanceof Error && err.message ? err.message : classifyGovernanceError(err, locale).title;
        setLandError(msg);
        setNotice({ tone: "err", text: msg });
      } finally {
        setMutating(false);
      }
    })();
  };

  const handleReadRackFile = useCallback(
    async (targetOrderId: string, file: MissionCabinetFile): Promise<string | null> => {
      if (!domain) return file.content ?? file.preview ?? null;
      const res = await transport.rpc<unknown>(MISSION_RPC.missionVaultRead, {
        ...domain,
        orderId: targetOrderId,
        file: file.name,
      });
      return extractVaultText(res) ?? file.content ?? file.preview ?? null;
    },
    [domain, transport],
  );

  const handleSaveRackFile = useCallback(
    async (targetOrderId: string, file: MissionCabinetFile, content: string): Promise<void> => {
      if (!domain) return;
      await transport.rpc(MISSION_RPC.missionVaultUpdate, {
        ...domain,
        orderId: targetOrderId,
        file: file.name,
        content,
        mode: "replace",
      });
      await refreshData();
    },
    [domain, transport, refreshData],
  );

  const handleAppendRackConstraint = useCallback(
    async (targetOrderId: string, file: MissionCabinetFile, line: string): Promise<string | null> => {
      if (!domain) return null;
      const res = await transport.rpc<unknown>(MISSION_RPC.missionVaultUpdate, {
        ...domain,
        orderId: targetOrderId,
        file: file.name,
        appendText: line,
        mode: "append",
      });
      await refreshData();
      const updated = extractVaultText(res);
      if (updated !== null) return updated;
      return await handleReadRackFile(targetOrderId, file);
    },
    [domain, transport, refreshData, handleReadRackFile],
  );

  const domainSummary = domain
    ? [projectName, server.topology?.name || domain.rootGraphId, domain.branchId].filter(Boolean).join(" / ")
    : L("未绑定产线", "No pipeline bound");

  return (
    <div className="mr-page" data-testid="mission-room-page">
      <MissionLauncherHeader
        domainBound={Boolean(domain)}
        domainSummary={domainSummary}
        goal={goal}
        teamMode={teamMode}
        humanFinalReview={humanFinalReview}
        hasActiveRootMission={hasActiveRootMission}
        allowConcurrent={allowConcurrent}
        criteriaText={criteriaText}
        deadlineMinutes={deadlineMinutes}
        allowedPrefabs={allowedPrefabs}
        activePresetId={activePresetId}
        modelDefaults={server.modelDefaults}
        models={server.models}
        loading={loading}
        mutating={mutating}
        onGoalChange={setGoal}
        onTeamModeChange={setTeamMode}
        onHumanFinalReviewChange={setHumanFinalReview}
        onAllowConcurrentChange={setAllowConcurrent}
        onCriteriaTextChange={setCriteriaText}
        onDeadlineMinutesChange={setDeadlineMinutes}
        onAllowedPrefabsChange={setAllowedPrefabs}
        onSelectPreset={handleSelectPreset}
        onLaunch={() => void handleLaunch()}
        onRefresh={() => void refreshData()}
        onToggleMobileInspector={() => setMobileInspectorOpen((v) => !v)}
        onOpenSettings={onOpenSettings}
      />

      {notice ? (
        <div className={`mr-notice tone-${notice.tone}`} role="status" data-testid="mission-notice">
          <span>{notice.text}</span>
          <button
            type="button"
            className="mr-icon-btn"
            aria-label={L("关闭提示", "Dismiss notice")}
            onClick={() => setNotice(null)}
          >
            <UiIcon name="close" size={11} />
          </button>
        </div>
      ) : null}

      <div className="mr-grid">
        <MissionRosterPane
          view={view}
          roots={orderTree.roots}
          childrenByParent={orderTree.childrenByParent}
          activeRootId={activeRootId}
          selectedOrderId={selectedOrderId}
          ephemeralWorkers={ephemeralWorkers}
          worktreeLeases={view?.worktreeLeases ?? []}
          liveCommanderStates={server.liveCommanderStates}
          liveToolsByActor={liveToolsByActor}
          mutating={mutating}
          usageForOrder={usageForOrder}
          onSelectRoot={(rootId) => setSelectedOrderId(rootId)}
          onSelectOrder={(oid) => setSelectedOrderId(oid)}
          onControl={handleControl}
          onLocateNode={onLocateNode}
          onMentionActor={(actorId) =>
            setBoardDraft((prev) => `${prev ? `${prev.trimEnd()} ` : ""}@${actorId} `)
          }
        />

        <MissionBoardFeed
          view={baseView}
          selectedOrderId={selectedOrderId}
          boardMessages={boardMessages}
          timelineEntries={timeline}
          liveStreamItems={liveStreams}
          mentionOptions={mentionOptions}
          draftText={boardDraft}
          sending={postingBoard}
          onDraftChange={setBoardDraft}
          onSelectOrder={(oid) => setSelectedOrderId(oid)}
          onSubmitPost={(payload) => void handleBoardPost(payload)}
        />

        <MissionEvidenceInspector
          open={mobileInspectorOpen}
          order={selectedOrder}
          card={selectedCard}
          activeReport={activeReport}
          reviewCheck={reviewCheck}
          delegationAudit={
            selectedOrderId && view?.delegationAuditByOrder
              ? (view.delegationAuditByOrder[selectedOrderId] ?? null)
              : null
          }
          worktreeLeases={selectedWorktrees}
          orderWorktreeSummary={selectedOrderWorktreeSummary}
          landConflicts={landConflicts}
          landError={landError}
          missionCabinet={selectedMissionCabinet}
          usageSummary={selectedOrderId ? usageForOrder(selectedOrderId) : null}
          proofExcerpts={proofExcerpts}
          actionById={actionById}
          busy={mutating}
          onReview={handleReview}
          onLandOrder={handleLandOrder}
          onLandWorktree={(runId) => handleWorktreeOp("land", runId)}
          onDiscardWorktree={(runId) => handleWorktreeOp("discard", runId)}
          onReadRackFile={handleReadRackFile}
          onSaveRackFile={handleSaveRackFile}
          onAppendRackConstraint={handleAppendRackConstraint}
          onSelectOrder={(oid) => setSelectedOrderId(oid)}
          onLocateNode={onLocateNode}
          onCloseMobile={() => setMobileInspectorOpen(false)}
        />
      </div>
    </div>
  );
}
