import { join } from "node:path";
import {
  canonicalJson,
  sha256Hex,
  type Governance as G,
  type SlotEntryRecord,
} from "@calcite/contract";
import type { RunArtifactSummary } from "@calcite/node-agent";
import { describeCapability, memberAddress, prefabRevisionHash } from "@calcite/graph";
import { mergedAccount, unifiedAccount, type ModelAccountSummary } from "../accounting.ts";
import { filterBoardMessagesForView } from "../board.ts";
import {
  projectTaskDelegationAudit,
  type DelegationMaterialVersion,
  type DelegationModelSource,
  type TaskDelegationAuditView,
} from "../delegation-brief.ts";
import { acceptedRefs, isBudgetedOrder } from "../order.ts";
import { getMissionCabinetView, rootOrderIdFor, type MissionCabinetView } from "../mission-vault.ts";
import { extractVerificationEvidenceForRun } from "../mechanical-assurance.ts";
import { buildChildReportEvidence, type ChildReportEvidence, type EvidenceSource } from "../review-evidence.ts";
import { resolveTaskMaterials } from "../task-references.ts";
import { deriveThreads } from "../threads.ts";
import type { Projection } from "../store.ts";
import type { ModelCallLedger } from "../budget.ts";
import type { EphemeralWorkerPool } from "../ephemeral-pool.ts";
import { collectSubtreeOrderIds, projectCachedOrderWorktreeSummary } from "./host-worktree-ops.ts";
import {
  describeIntent,
  signReceiptsForOrders,
  type HostRuntimeContext,
  type OrderCostMeter,
  type TeamTurn,
} from "./host-types.ts";

export function createHostQueries(
  ctx: HostRuntimeContext,
  deps?: { ephemeralPool?: EphemeralWorkerPool },
) {
  const {
    workspace,
    domain,
    graphId,
    branchId,
    packageStore,
    prefabs,
    archive,
    store,
    now,
    assertOpen,
    topology,
    policyFor,
    canUseVault,
    getIndex,
  } = ctx;

  function members(actor: G.Endpoint): G.Member[] {
    assertOpen();
    if (actor.rootGraphId !== graphId || actor.branchId !== branchId) {
      throw new Error("会话与当前任务域不符");
    }
    const index = getIndex();
    let id = "assistant";
    if (actor.kind === "commander") {
      const m = index.byAddress.get(memberAddress(actor));
      if (!m?.commanderId || m.incarnation !== actor.incarnation) throw new Error("指挥官身份已失效");
      id = "commander:" + m.commanderId;
    }
    return (index.children.get(id) ?? []).map(k => structuredClone(index.byAddress.get(memberAddress(k))!));
  }

  /**
   * 模型账本摘要（统一可用额、视图与子单结算共用同一口径）。
   * 子单验收会把模型直接消费折入订单 spent（modelFolded）；这里扣除已折入部分，
   * 避免统一可用额/mergedAccount 对同一笔费用二次扣减产生假债务。
   */
  function modelSummaryFor(
    orderId: string,
    governanceAvailable: number,
    ledger: Projection["ledger"],
  ): ReturnType<ModelCallLedger["accountSummary"]> | undefined {
    const summary = workspace.modelCalls?.accountSummary(orderId, governanceAvailable);
    if (summary === undefined) return undefined;
    const folded = ledger.modelFolded?.get(orderId) ?? 0;
    return {
      ...summary,
      spent: Math.max(0, summary.spent - folded),
      directSpent: Math.max(0, summary.directSpent - folded),
      available: governanceAvailable - summary.reserved - summary.unknown
        - Math.max(0, summary.spent - folded),
    };
  }

  function modelAccount(orderId: string): ModelAccountSummary | undefined {
    const snapshot = store.snapshot();
    const balance = snapshot.ledger.accounts.get(orderId);
    const summary = modelSummaryFor(orderId, balance?.available ?? 0, snapshot.ledger);
    if (summary === undefined) return undefined;
    return {
      reserved: summary.reserved, unknown: summary.unknown, spent: summary.spent,
      directSpent: summary.directSpent, transferred: summary.transferred, overrun: summary.overrun,
    };
  }

  /** 调用者的直属可操作集：指挥官本人与其直辖成员；助手根为其直辖指挥官。 */
  function scopeKeys(actor: G.Endpoint): G.NodeKey[] {
    const index = getIndex();
    if (actor.kind === "assistant") return [...(index.children.get("assistant") ?? [])];
    const self = index.byAddress.get(memberAddress(actor));
    if (!self?.commanderId || self.incarnation !== actor.incarnation) return [];
    return [self.key, ...(index.children.get("commander:" + self.commanderId) ?? [])];
  }

  /** 任务当前可用的能力 = 其生效策略白名单，逐项带预制件摘要与端口。 */
  function capabilities(orderId: string, query: string): G.Capability[] {
    const current = policyFor(orderId);
    if (!current) return [];
    const needle = query.trim().toLowerCase();
    return current.allowedPrefabIds.flatMap(prefabId => {
      const capability = describeCapability(prefabs, prefabId);
      if (!capability) return [];
      return !needle || capability.prefabId.toLowerCase().includes(needle) ||
        capability.purpose.toLowerCase().includes(needle) ? [capability] : [];
    });
  }

  /** 助手根可授予上限：全部可实例化预制件（模板包、芯片、助手与共享节点除外）。 */
  function allPrefabIds(): readonly string[] {
    return prefabs.list({}).filter(def => def.assetKind !== "pack" && def.assetKind !== "chamber" &&
      def.defaults.subgraph?.mode !== "chamber" && def.defaults.authority?.role !== "assistant" &&
      def.defaults.sharedNode === undefined && def.defaults.assistantProxy === undefined).map(def => def.id);
  }

  /** 预制件摘要表：调用者可操作范围内已有节点的预制件 + 本次创建意图引用的预制件。 */
  function prefabHashes(actor: G.Endpoint, extra: readonly string[]): Record<string, string> {
    const graph = topology();
    const ids = new Set(extra);
    for (const key of scopeKeys(actor)) {
      if (key.chamberPath.length) continue;
      const prefabId = graph.nodes[key.nodeUid]?.prefabId;
      if (prefabId) ids.add(prefabId);
    }
    const out: Record<string, string> = {};
    for (const id of ids) {
      if (prefabs.get(id) === undefined) throw new Error(`预制件不存在：${id}`);
      out[id] = prefabRevisionHash(prefabs, id);
    }
    return out;
  }

  /** 把一次槽位留档压成有界摘要：状态、摘要、路径与前若干行，绝不整份塞进上下文。 */
  function summarizeEntry(nodeUid: string, entry: SlotEntryRecord): RunArtifactSummary {
    const content = typeof entry.output.content === "string" ? entry.output.content : "";
    const lines = content.split(/\r?\n/);
    let head = lines.slice(0, 6).join("\n");
    if (head.length > 600) head = head.slice(0, 600);
    if (head.length < content.length) head += "\n…";
    return {
      runId: entry.runId,
      nodeUid,
      entry: entry.entry,
      status: entry.status,
      digest: sha256Hex(canonicalJson(entry.output)),
      path: `.calcite/graphs/${graphId}/archive/branches/${branchId}/slots/${nodeUid}/entries/${String(entry.entry).padStart(4, "0")}.json`,
      bytes: Buffer.byteLength(content, "utf8"),
      head,
    };
  }

  /** 扫描本任务所有已结束步骤对应的真实归档条目；缺失或损坏的槽位跳过而不阻塞回合。 */
  function runArtifacts(write: G.OrderWrite): RunArtifactSummary[] {
    const out: RunArtifactSummary[] = [];
    const seen = new Set<string>();
    for (const step of write.steps) {
      const execution = step.execution;
      if (execution?.kind !== "run" || !("nodeUid" in step.assignee)) continue;
      if (seen.has(execution.runId)) continue;
      let entries: SlotEntryRecord[];
      try {
        entries = archive.listEntries(graphId, branchId, step.assignee.nodeUid);
      } catch {
        continue;
      }
      const entry = entries.findLast(item => item.runId === execution.runId);
      if (!entry) continue;
      seen.add(execution.runId);
      out.push(summarizeEntry(step.assignee.nodeUid, entry));
    }
    return out;
  }

  /**
   * 解析一条 proof.ref 的原始证据：
   * - 运行引用：读取该子任务步骤对应槽位的归档条目；
   * - 子报告引用：退化为该报告摘要（报告本身是更高一层的聚合证据）。
   */
  function evidenceSourceFor(write: G.OrderWrite, ref: string, s: Projection): EvidenceSource | undefined {
    for (const step of write.steps) {
      const execution = step.execution;
      if (execution?.kind !== "run" || execution.runId !== ref) continue;
      const candidateNodeUids: string[] = [];
      if ("nodeUid" in step.assignee) candidateNodeUids.push(step.assignee.nodeUid);
      if (deps?.ephemeralPool) {
        for (const w of deps.ephemeralPool.snapshot({ orderId: write.order.id })) {
          if (w.stepId === step.id && !candidateNodeUids.includes(w.workerId)) {
            candidateNodeUids.push(w.workerId);
          }
        }
      }
      let resolvedNodeUid: string | undefined;
      let entry: SlotEntryRecord | undefined;
      for (const uid of candidateNodeUids) {
        try {
          const found = archive.listEntries(graphId, branchId, uid).findLast((item) => item.runId === ref);
          if (found) {
            resolvedNodeUid = uid;
            entry = found;
            break;
          }
        } catch {
          continue;
        }
      }
      if (!entry || !resolvedNodeUid) continue;
      const content = typeof entry.output.content === "string" ? entry.output.content : canonicalJson(entry.output);
      const runDir = join(workspace.workspaceDir, ".calcite", "graphs", graphId, "runs", ref);
      const verificationEvidence = extractVerificationEvidenceForRun({
        runId: ref,
        entry,
        ...(workspace.worktreePool ? { worktreePool: workspace.worktreePool } : {}),
        runDir,
      });
      return {
        runId: ref,
        status: entry.status,
        digest: sha256Hex(canonicalJson(entry.output)),
        path: `.calcite/graphs/${graphId}/archive/branches/${branchId}/slots/${resolvedNodeUid}/entries/${String(entry.entry).padStart(4, "0")}.json`,
        bytes: Buffer.byteLength(content, "utf8"),
        content,
        ...(Number.isFinite(entry.timestamp) ? { observedAt: entry.timestamp } : {}),
        assurance: entry.assurance,
        ...(verificationEvidence !== undefined ? { verificationEvidence } : {}),
      };
    }
    const report = s.reports.get(ref);
    if (report) {
      return {
        reportId: report.id,
        status: report.final ? "final" : "partial",
        digest: sha256Hex(canonicalJson(report)),
        bytes: Buffer.byteLength(report.summary, "utf8"),
        content: report.summary,
      };
    }
    return undefined;
  }

  /** 直属子任务待验收报告的证据视图（按子订单过滤 awaiting_review）。 */
  function childReportEvidence(orders: readonly G.Order[], snapshot: Projection = store.snapshot()): ChildReportEvidence[] {
    const s = snapshot;
    const out: ChildReportEvidence[] = [];
    for (const order of orders) {
      if (order.status !== "awaiting_review" || !order.activeReportId) continue;
      const write = s.orders.get(order.id);
      const report = s.reports.get(order.activeReportId);
      if (!write || !report) continue;
      out.push(buildChildReportEvidence({
        order: write.order,
        report,
        artifactForRef: (ref) => evidenceSourceFor(write, ref, s),
        workspaceDir: workspace.workspaceDir,
        acceptanceAt: now(),
      }));
    }
    return out;
  }

  function resolveReferences(s: Projection, write: G.OrderWrite, refs: G.TaskReference[]) {
    return resolveTaskMaterials(s, write, refs, {
      workspaceDir: workspace.workspaceDir,
      agentDir: workspace.agentDir,
      vault: workspace.vault,
      mounts: workspace.mounts,
      canUseVault,
      grants: actor => {
        const node = actor.kind === "commander" ? packageStore.loadTopology(graphId)?.nodes[actor.nodeUid] : undefined;
        return node ? prefabs.resolveInstance(node).mountGrants ?? [] : [];
      },
      readOutput: (owner, ref) => evidenceSourceFor(owner, ref, s),
    });
  }

  // A broken reference must not prevent a commander from asking for a replacement.
  // Actual delegation and execution still require all selected items to resolve.
  function turnReferences(write: G.OrderWrite): Pick<TeamTurn, "taskMaterials" | "referenceIssues"> {
    if (!write.order.references?.length) return {};
    const snapshot = store.snapshot();
    const taskMaterials: G.TaskMaterial[] = [];
    const referenceIssues: string[] = [];
    for (const item of write.order.references) {
      try { taskMaterials.push(...resolveReferences(snapshot, write, [item])); }
      catch { referenceIssues.push(item.ref); }
    }
    return { taskMaterials, ...(referenceIssues.length ? { referenceIssues } : {}) };
  }

  /** U13#delegation-model：把订单真实派工信息、模型来源、资料版本与验收/返工记录投影为只读审计视图。 */
  function delegationAuditForOrder(s: Projection, write: G.OrderWrite): TaskDelegationAuditView {
    const order = write.order;
    const ownerNodeUid = order.assignee.kind === "commander"
      ? order.assignee.nodeUid
      : `assistant:${order.assignee.threadId}`;

    // 1. 模型来源：优先使用运行时观测到的真实执行记录，次选模型调用账本 usage，最后回落节点预期配置（显式标注 expectedOnly）。
    let effectiveProvider: string | null = null;
    let effectiveModel: string | null = null;
    let modelSource: DelegationModelSource = "unknown";
    let modelIsExpectedOnly = true;

    const observed = workspace.orderModelProvenance?.(order);
    if (observed) {
      effectiveProvider = observed.effectiveProvider;
      effectiveModel = observed.effectiveModel;
      modelSource = observed.modelSource;
      modelIsExpectedOnly = observed.modelIsExpectedOnly;
    } else {
      const assistantSessionAccount = order.assignee.kind === "assistant"
        ? `session:${order.assignee.threadId}`
        : undefined;
      const allCallRecords = workspace.modelCalls?.records() ?? [];
      const orderCalls = allCallRecords.filter(
        (rec) => rec.accountId === order.id && typeof rec.usage?.model === "string" && rec.usage.model.trim(),
      );
      const sessionCalls = assistantSessionAccount
        ? allCallRecords.filter(
            (rec) => rec.accountId === assistantSessionAccount && typeof rec.usage?.model === "string" && rec.usage.model.trim(),
          )
        : [];
      const latestCall = orderCalls.at(-1) ?? sessionCalls.at(-1);
      if (latestCall?.usage?.model) {
        effectiveModel = latestCall.usage.model.trim();
        modelSource = order.assignee.kind === "assistant" ? "inherited" : "unknown";
        modelIsExpectedOnly = false;
      } else if (order.assignee.kind === "commander") {
        try {
          const node = packageStore.loadTopology(graphId)?.nodes[order.assignee.nodeUid];
          if (node) {
            const resolved = prefabs.resolveInstance(node);
            const provider = resolved.provider?.trim() || null;
            const model = resolved.model?.trim() || null;
            if (provider || model) {
              const rawSel = (node.overrides as Record<string, unknown> | undefined)?.selectionSource
                ?? (node.overrides as Record<string, unknown> | undefined)?.modelSelectionSource;
              effectiveProvider = provider;
              effectiveModel = model;
              modelSource = rawSel === "user_explicit" ? "explicit" : "unknown";
              modelIsExpectedOnly = true;
            }
          }
        } catch {
          /* 节点拓扑暂不可读时保持 null，不伪造 */
        }
      }
    }

    // 2. 原始任务单文本：优先读取父步骤上由 composeDelegationBrief 生成的真实 guidanceText，否则拼接目标与父步骤 expected。
    const parentStep = order.parent
      ? s.orders.get(order.parent.orderId)?.steps.find(step => step.id === order.parent?.stepId)
      : undefined;
    const composedBrief = (parentStep as {
      delegationBrief?: {
        guidanceText?: string;
        coreContract?: { materialVersions?: DelegationMaterialVersion[] };
      };
    } | undefined)?.delegationBrief;
    const expectedText = parentStep?.expected?.trim();
    const objectiveText = order.objective.trim();
    const originalBriefText = composedBrief?.guidanceText?.trim()
      || (expectedText && expectedText !== objectiveText
        ? `${objectiveText}\nExpected: ${expectedText}`
        : objectiveText);

    // 3. 资料版本清单（仅真实引用的 references 或 composedBrief.coreContract.materialVersions，绝不凭空编造）。
    const materialVersions: DelegationMaterialVersion[] = (order.references?.length
      ? order.references.map(ref => ({
          ref: ref.ref,
          version: ref.revision !== undefined ? `rev-${ref.revision}` : "latest",
          source: ref.source,
          ...(ref.purpose ? { purpose: ref.purpose } : {}),
        }))
      : (composedBrief?.coreContract?.materialVersions ?? []));

    // 4. 验收结果与返工缺口：按报告序号与批阅顺序取最近一条真实裁决。
    const orderReports = [...s.reports.values()]
      .filter(rep => rep.orderId === order.id)
      .sort((a, b) => a.seq - b.seq);
    const orderedRulings: G.Ruling[] = [];
    for (const rep of orderReports) {
      const list = s.rulings.get(rep.id);
      if (list?.length) orderedRulings.push(...list);
    }
    const latestRuling = orderedRulings.at(-1);
    const latestRework = orderedRulings.findLast(
      r => r.decision.kind === "rework" || r.decision.kind === "supplement",
    );
    const reviewOutcome = latestRuling?.decision.kind
      ?? (order.status === "accepted" ? "accept" : null);
    const reworkReason = latestRework && "reason" in latestRework.decision
      ? (latestRework.decision.reason ?? null)
      : null;

    return projectTaskDelegationAudit({
      ownerNodeUid,
      effectiveProvider,
      effectiveModel,
      modelSource,
      modelIsExpectedOnly,
      originalBriefText,
      materialVersions,
      reviewOutcome,
      reworkReason,
    });
  }

  /** Simple per-order cost meter + optional `maxCostMicros` circuit breaker (zero ledger overhead on default runs). */
  function orderCostMeter(orderId: string, snapshot: Projection = store.snapshot()): OrderCostMeter | undefined {
    const write = snapshot.orders.get(orderId);
    if (!write) return undefined;
    const order = write.order;
    const rawMax = (order.limits as G.Limits & { maxCostMicros?: number }).maxCostMicros;
    const maxCostMicros = typeof rawMax === "number" && Number.isSafeInteger(rawMax) && rawMax > 0
      ? rawMax
      : null;
    const budgeted = isBudgetedOrder(order) && snapshot.ledger.accounts.has(order.id);
    let spentMicros = 0;
    if (budgeted) {
      const bal = snapshot.ledger.accounts.get(order.id);
      const summary = modelSummaryFor(order.id, bal?.available ?? 0, snapshot.ledger);
      spentMicros = (bal?.spent ?? 0) + (summary?.spent ?? 0);
    } else {
      const modelSummary = workspace.modelCalls?.accountSummary(order.id, 0);
      spentMicros += modelSummary?.spent ?? 0;
      const countedRunIds = new Set<string>();
      for (const step of write.steps) {
        const exec = step.execution;
        if (exec?.kind !== "run" || !("nodeUid" in step.assignee) || countedRunIds.has(exec.runId)) continue;
        countedRunIds.add(exec.runId);
        try {
          const entry = archive.listEntries(graphId, branchId, step.assignee.nodeUid)
            .findLast((item) => item.runId === exec.runId);
          if (entry?.cost?.estimatedUsd && Number.isFinite(entry.cost.estimatedUsd) && entry.cost.estimatedUsd > 0) {
            spentMicros += Math.ceil(entry.cost.estimatedUsd * 1e6);
          }
        } catch {
          /* ignore missing slot */
        }
      }
    }
    return {
      orderId: order.id,
      spentMicros,
      estimatedUsd: Math.round(spentMicros) / 1e6,
      maxCostMicros,
      exceeded: maxCostMicros !== null && spentMicros >= maxCostMicros,
      budgetMode: budgeted ? "legacy_double_ledger" : "metered",
    };
  }

  /** 域视图：分页任务、成员、申请、余额、策略与预演摘要。 */
  function view(options: { orderId?: string; cursor?: string; limit?: number } = {}) {
    assertOpen();
    const s = store.snapshot();
    const limit = options.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new Error("分页大小无效");
    const all = [...s.orders.values()].map(w => w.order).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
      .filter(order => !options.orderId || order.id === options.orderId);
    const start = options.cursor ? all.findIndex(order => order.id === options.cursor) + 1 : 0;
    if (start < 0 || start > all.length) throw new Error("分页游标无效，请刷新视图");
    const page = all.slice(start, start + limit);
    const ids = new Set(page.map(order => order.id));
    const writes = [...s.orders.values()].filter(write => ids.has(write.order.id));
    const assignees = new Set(page.map(order => canonicalJson(order.assignee)));
    const nextCursor = start + limit < all.length ? page.at(-1)?.id : undefined;
    const signReceipts = signReceiptsForOrders(s, page);
    const ephemeralWorkers = deps?.ephemeralPool
      ? deps.ephemeralPool.snapshot(options.orderId ? { orderId: options.orderId } : undefined)
      : undefined;
    const index = getIndex();
    const targetOrderForBoard = options.orderId ? s.orders.get(options.orderId)?.order : undefined;
    const assigneeTokens: string[] = [];
    if (targetOrderForBoard) {
      if (targetOrderForBoard.assignee.kind === "commander") {
        assigneeTokens.push(targetOrderForBoard.assignee.nodeUid);
        const member = index.byAddress.get(memberAddress(targetOrderForBoard.assignee));
        if (member?.commanderId) assigneeTokens.push(member.commanderId);
      } else {
        assigneeTokens.push(targetOrderForBoard.assignee.threadId, "assistant", "coordinator");
      }
    }
    const boardMessages = filterBoardMessagesForView(s.boardMessages, {
      ...(options.orderId ? { orderId: options.orderId, assigneeTokens } : {}),
    });
    const worktreeLeases = workspace.worktreePool
      ? workspace.worktreePool
          .listLeases(options.orderId)
          .filter((lease) => (options.orderId ? true : ids.has(lease.orderId)))
          .map((lease) => structuredClone(lease))
      : [];
    const summaryOrderIds = options.orderId
      ? collectSubtreeOrderIds(s.orders, options.orderId)
      : [...ids];
    const orderWorktreeSummary = projectCachedOrderWorktreeSummary(workspace.worktreePool, summaryOrderIds);

    const missionCabinetsByOrder: Record<string, MissionCabinetView> = {};
    if (workspace.vault) {
      const seenRoots = new Set<string>();
      for (const order of page) {
        const rootId = rootOrderIdFor(s.orders, order.id);
        if (seenRoots.has(rootId)) continue;
        seenRoots.add(rootId);
        const rack = getMissionCabinetView(workspace.vault, rootId, { writable: true });
        if (rack) missionCabinetsByOrder[rootId] = rack;
      }
    }
    const primaryMissionCabinet: MissionCabinetView | undefined = (() => {
      if (options.orderId) {
        return missionCabinetsByOrder[rootOrderIdFor(s.orders, options.orderId)];
      }
      const activeRoot = page.find(
        (order) => !order.parent && ["issued", "running", "awaiting_review"].includes(order.status) && missionCabinetsByOrder[order.id],
      );
      if (activeRoot) return missionCabinetsByOrder[activeRoot.id];
      const firstKey = Object.keys(missionCabinetsByOrder)[0];
      return firstKey ? missionCabinetsByOrder[firstKey] : undefined;
    })();
    const orderCostByOrder: Record<string, OrderCostMeter> = {};
    for (const write of writes) {
      const meter = orderCostMeter(write.order.id, s);
      if (meter) orderCostByOrder[write.order.id] = meter;
    }
    return {
      ...domain, seq: s.receipts.size,
      orders: page.map(order => structuredClone(order)),
      goalsByOrder: Object.fromEntries(writes.map(write => [write.order.id, structuredClone(write.goals)])),
      stepsByOrder: Object.fromEntries(writes.map(write => [write.order.id, structuredClone(write.steps)])),
      pending: [...s.reports.values()].filter(r => ids.has(r.orderId) &&
        s.orders.get(r.orderId)?.order.activeReportId === r.id).map(r => ({ orderId: r.orderId, report: structuredClone(r) })),
      threads: deriveThreads(s, { orderIds: ids }),
      members: [...index.byAddress.values()].map(member => structuredClone(member)),
      requests: [...s.requests.values()].filter(r => ids.has(r.orderId) ||
        r.recipient !== "user" && assignees.has(canonicalJson(r.recipient))).map(r => structuredClone(r)),
      // 订单账本原样分列（不含模型消费），供核对与机器消费。
      orderBalances: [...s.ledger.accounts.values()].filter(b => ids.has(b.orderId)).map(b => structuredClone(b)),
      // 展示用合并余额：订单账本 + 模型账本（已核实消费/未核实预留），
      // 恒等式 authorized = orderSpent + orderReserved + modelSpent
      //            + modelReserved + modelUnknown + available。
      // 负数 available 原样保留为 debtMicros，绝不钳成 0。
      balances: [...s.ledger.accounts.values()].filter(b => ids.has(b.orderId)).map(b => {
        const summary = modelSummaryFor(b.orderId, b.available, s.ledger);
        return mergedAccount(unifiedAccount(b, summary));
      }),
      policies: Object.fromEntries([...s.policies].filter(([orderId]) => ids.has(orderId))
        .map(([orderId, policy]) => [orderId, structuredClone(policy)])),
      // 报告可引用的已验收工作（按订单分列）：runId / 已验收子报告 report id。
      // 让治理快照直接给出合法 proof.ref，避免模型用订单号或未验收 run 反复试错。
      acceptedWorkByOrder: Object.fromEntries(writes.map(write => [write.order.id,
        acceptedRefs(write, orderId => s.orders.get(orderId)?.order.activeReportId)])),
      // 子报告验收证据（按子订单）：冻结 criteria、proof 引用、对应运行产物摘录与提示。
      // 只提供事实，不替代模型判断；没有待验收子报告时为空表。
      reviewEvidenceByOrder: Object.fromEntries(childReportEvidence(page, s)
        .map(evidence => [evidence.orderId, evidence])),
      // U13#delegation-model：任务派工与实际模型审计投影（按 orderId 映射，只读展示）。
      delegationAuditByOrder: Object.fromEntries(writes.map(write => [write.order.id,
        delegationAuditForOrder(s, write)])),
      previews: Object.fromEntries([...s.previews].map(([ref, preview]) => [ref, {
        digest: preview.batch.opsDigest ?? "",
        changes: preview.batch.intents.map(describeIntent),
        estimatedMicros: 0,
        recovery: "批准后按同一批次提交一次图变更；基线或策略变化时必须重新预演",
      }])),
      // G22：模型调用账本（与订单账本分开记账）；费用只引用已核实记录。
      modelCalls: [...(workspace.modelCalls?.records() ?? [])]
        .filter(record => ids.has(record.accountId))
        .map(record => structuredClone(record)),
      // 会话额度转入本域订单的已核实消费单独列出，避免与直接调用记录重复。
      modelTransfers: Object.values(workspace.modelCalls?.transfers() ?? {})
        .filter(transfer => ids.has(transfer.to))
        .map(transfer => structuredClone(transfer)),
      modelBalances: page.map(order => {
        const governanceAvailable = s.ledger.accounts.get(order.id)?.available ?? 0;
        const summary = modelSummaryFor(order.id, governanceAvailable, s.ledger);
        const unified = unifiedAccount(s.ledger.accounts.get(order.id), summary);
        return {
          orderId: order.id,
          governanceAvailable,
          // 与订单账本分列：模型账本的预留/未核实/已核实/溢出各自独立。
          modelReserved: summary?.reserved ?? 0,
          modelUnknown: summary?.unknown ?? 0,
          modelSpent: summary?.spent ?? 0,
          modelDirectSpent: summary?.directSpent ?? 0,
          modelTransferred: summary?.transferred ?? 0,
          modelOverrun: summary?.overrun ?? 0,
          modelAvailable: summary?.available ?? governanceAvailable,
          unifiedAvailable: unified.available,
          debtMicros: unified.debtMicros,
          unreconciledReservedMicros: unified.unreconciledReservedMicros,
        };
      }),
      // 全域根余额汇总：子单 authorized 来自父单委派，逐单相加会重复计入；
      // 需要总预算/总可用时只汇总根单。
      balanceTotals: (() => {
        const rootIds = new Set([...s.orders.values()]
          .filter(write => !write.order.parent).map(write => write.order.id));
        const totals = {
          scope: "root-only" as const, orderCount: rootIds.size,
          authorized: 0, orderSpent: 0, orderReserved: 0, modelSpent: 0,
          modelReserved: 0, modelUnknown: 0, available: 0, debtMicros: 0,
          unreconciledReservedMicros: 0,
        };
        for (const balance of s.ledger.accounts.values()) {
          if (!rootIds.has(balance.orderId)) continue;
          const summary = modelSummaryFor(balance.orderId, balance.available, s.ledger);
          const unified = unifiedAccount(balance, summary);
          totals.authorized += unified.authorized;
          totals.orderSpent += unified.orderSpent;
          totals.orderReserved += unified.orderReserved;
          totals.modelSpent += unified.modelSpent;
          totals.modelReserved += unified.modelReserved;
          totals.modelUnknown += unified.modelUnknown;
          totals.available += unified.available;
          totals.debtMicros += unified.debtMicros;
          totals.unreconciledReservedMicros += unified.unreconciledReservedMicros;
        }
        return totals;
      })(),
      // T8-05：当前页已验收订单的用户签收回执（按 orderId 映射；无回执时省略字段）。
      ...(Object.keys(signReceipts).length > 0 ? { receipts: signReceipts } : {}),
      // SW-2：运行态临时 Swarm 工人池投影（不写入持久 GraphTopologyDef；可选数组）。
      ...(ephemeralWorkers !== undefined ? { ephemeralWorkers } : {}),
      // SW-2/3：当前域活跃隔离 Worktree 租约投影（含 diff 统计与文件路径，供作战室验收落盘）。
      worktreeLeases,
      ...(orderWorktreeSummary !== undefined ? { orderWorktreeSummary } : {}),
      // 任务知识架投影（主聚焦任务 + 多根映射）。
      ...(primaryMissionCabinet !== undefined ? { missionCabinet: primaryMissionCabinet } : {}),
      ...(Object.keys(missionCabinetsByOrder).length > 0 ? { missionCabinetsByOrder } : {}),
      // 轻量化单订单成本计量与可选 maxCostMicros 熔断状态。
      orderCostByOrder,
      // SW-3：共享任务看板最近消息（按时间/seq 升序，最多 100 条）。
      boardMessages,
      ...(nextCursor ? { nextCursor } : {}),
    };
  }

  return {
    members,
    modelSummaryFor,
    modelAccount,
    orderCostMeter,
    scopeKeys,
    capabilities,
    allPrefabIds,
    prefabHashes,
    summarizeEntry,
    runArtifacts,
    evidenceSourceFor,
    childReportEvidence,
    resolveReferences,
    turnReferences,
    view,
  };
}
